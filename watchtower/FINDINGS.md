# Watchtower findings, 3–4 December 2026

Corpus: 3,227 transactions, including 400 Lean Escrow scenarios and 277 real instructions from mainnet blocks at slot 477,144,123 to the 14
most-called deployed programs (`watchtower/reference/mainnet-programs.json`).

Reference: Agave 4.3 (LiteSVM 0.18.2) with every feature live on mainnet-beta at slot 477,131,709
(`watchtower/reference/mainnet-features.json`). Feature activation slots below are read from the feature
accounts on mainnet. Every finding has reproducers in the commit's result file under `watchtower/results/`.

## Lean Client (MidTermDev/lean-Solana-client) at `25ba439`

2,856 of 3,115 cases identical (91.7%). Skipped, because `leansol tx` cannot take them: 12 mainnet cases whose
accounts exceed the 128 KiB limit on a command-line argument (how it takes account data), and the 100 escrow
Reclaim cases, which check a deadline against the Clock (`leansol tx` builds its Clock from `--slot` alone, with
Unix time 0). Every Lean-compiled program is identical (750 of 750), all 300 escrow cases, and 244 of 265 mainnet
instructions.

### 1. The post-transaction balance check predates SIMD-0392

`relax_post_exec_min_balance_check` (`BY4JhHLahVzS9ynfDz4exzGPbVXhFmJvEyMWsXbDBqME`) is live since slot
443,664,000. Agave now treats an existing account below the rent-exempt minimum as grandfathered. After the
transaction it may stay below the minimum only if its owner is unchanged, its data did not grow and **its
balance did not drop**.

`Bank.rentAllowed` (`lib/Solana/Bank.lean:266`) applies the earlier rule: it may stay below the minimum only if
its size is unchanged and **it was not given more**. The owner is not checked. The two rules differ in three
directions:

| Below-minimum account | Agave (mainnet) | Lean Client |
|---|---|---|
| `Assign` to a new owner, balance unchanged | `InsufficientFundsForRent` | succeeds |
| receives lamports, still below the minimum | succeeds | `InsufficientFundsForRent` |
| sends lamports, still above zero | `InsufficientFundsForRent` | succeeds |

On 4,000 System cases with rent at mainnet's rate, these accounted for every remaining divergence: 77 owner
changes, 12 top-ups and 5 cases where the two rules reject different accounts first. Reproducer: System case 75
(`Assign` of an account holding 650,239 lamports and 165 bytes).

### 2. Non-memory VM faults do not consume the whole budget

`deplete_cu_meter_on_vm_failure` (`B7H2caeia4ZFcpE3QcgMqbiWiBtWrdBRBSJ1DY6Ktxbq`) is live since slot
327,888,000. When a program faults in the VM, Agave charges every remaining compute unit. Lean Client does this
for memory faults (`lib/Solana/Sbpf.lean:1202`) but not for division by zero (`Sbpf.lean:494`, `:518`) and the
other faults that `break` without `units := budget`. All 74 such cases in the sBPF suite divide by zero in a
register. Agave reports 200,000 units and Lean Client reports what ran (76 in sBPF case 0). Compute consumed counts
toward block cost limits.

### 3. `leansol tx` assumes rent of 6,960 lamports a byte

`Sysvars.standard` (`lib/Solana/SbpfBase.lean:972`) says "Rent is what Agave serves today: 6,960". Mainnet moved
to 6,333 at slot 444,096,000 (`set_lamports_per_byte_to_6333`, SIMD-0437) and to 5,080 at slot 446,256,000
(`set_lamports_per_byte_to_5080`). `getMinimumBalanceForRentExemption(165)` returns 1,488,440 today.
`Features.lean` does not list either feature, so replay from a snapshot taken before slot 444,096,000 would keep
6,960 across those epochs. Replay from a later snapshot reads the right rate from the Rent sysvar.

With the default patched to 5,080, ATA goes from 204 to 300 of 300 identical and System from 389 to 395 of 400.

It shows up in a deployed program. On Pump.fun's `SweepCreatorFee` (transaction
`pkJLwBcBCLFqWhh87PUro81KnvoK7yDkerakxpzmuZuAKga8hGKutDfMMN15n67Y44GHjHhH8W1iSGPWnNQA82Z`, instruction 2), Agave
logs "Nothing to sweep for fee bucket 1" and uses 27,484 units. `leansol tx` moves 627,920 lamports from
`CrChvQweorRMtMjg8tqqzWPpQGHMho2UPn4w626kDmR7` to `H96AWBkpN6E1WtQMRnH8eqAH8VMDoaEF8JH3Ly7FTu88` and uses 29,459.
Rebuilt with rent at 5,080, `leansol tx` reports exactly what Agave does.

### 4. Lamport amounts of 20 digits are refused

`RunProgram.number` (`client/RunProgram.lean:66`) rejects strings longer than 19 digits. Balances from 10^19 to
2^64 − 1 are valid. That affects 55 token cases whose accounts hold `u64::MAX − 5` lamports.

### 5. Compute differs by 420 units in a bonding-curve program

13 instructions to `6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB` (logs `BondingCurveV3`, `BuyExactQuoteInV2`) end in
the same Anchor `ConstraintSeeds` error with the same logs on both, but Agave reports 41,764 units and Lean Client
41,344. The cause is not isolated yet.

### Not a finding: Lean Client is ahead of LiteSVM

Lean Client already runs mainnet's new program-input ABI: `virtual_address_space_adjustments` (slot
473,472,000), `account_data_direct_mapping` (slot 473,904,000) and `direct_account_pointers_in_program_input`
(slot 476,064,000). Against LiteSVM 0.18.2's own feature list it scored 179 of 300 on sBPF. Against mainnet's
features it scores 224, and every remaining sBPF divergence is finding 2 except two cases.

## lean-svm-jit (aeyakovenko/lean-svm-jit) at `94c5a23`

At `94c5a23` ("Native AArch64 sBPF JIT + 100% 3-block mainnet parity"): 2,691 (eager) and 2,688 (lazy) of 3,227
cases identical (83.3%), up from 78 to 287 of 400 System cases. All 400 escrow cases are identical. Mainnet
instructions: 201 and 198 of 277; findings 6 to 10 are all still present at this commit.

### 6. `sol_log_data` writes no log

`crates/lean-svm-jit/src/syscalls.rs:307` charges the syscall's compute and returns without recording
`Program data: …`. Anchor's `emit!` uses it, so the events of deployed programs never appear in the logs; the
field pointers are never checked either (Agave fails on one it cannot read), and `sol_log_pubkey` logs hex where
Agave logs base58. 15 PumpSwap mainnet instructions differ by these lines. Fixed, with the privilege-escalation
error (finding 8), in [aeyakovenko/lean-svm-jit#9](https://github.com/aeyakovenko/lean-svm-jit/pull/9): on that
branch the mainnet suite goes from 201 to 221 of 277 (eager).

A further 22 CBwB3t6H instructions differ only by the `Program return:` line Agave logs when a program sets
return data, which lean-svm-jit never writes; [#7](https://github.com/aeyakovenko/lean-svm-jit/pull/7) adds it.

### 7. Lazy mode runs out of memory on a Phoenix instruction

Phoenix instruction 0 of `2J12QdP7ztVVGgiRAiit1PvG3i9BVJP44s2FqLwjKWmRiJdBDuGPu8xUQfAr5x9BkDNw4kfVJY4pVRPfj3G3pRdg`
succeeds on Agave and in eager mode, with identical results (155,639 units). In `JitMode::OnTheFly` the process
fails to allocate memory and aborts (3 instructions; measured on Windows, where the JIT runs emitted code through
the repository's software executor).

### 8. CPI privilege escalation has the wrong error

`crates/lean-svm-jit/src/runtime.rs:725` and `:728` reject a CPI that asks for a signer or writable privilege the
caller lacks, as Agave does, but return `Custom(8)` and `Custom(5)` rather than `PrivilegeEscalation` (5 FLASHX
instructions).

### 9. The program-input ABI is the one from before slot 473,904,000

None of the three ABI features above are implemented. With account data mapped directly, a store past the end of
a writable account's data fails with `InvalidRealloc`, and a read past the end of a read-only account's data fails
with `AccountDataTooSmall`. lean-svm-jit treats the 10 KiB realloc padding as ordinary memory. In 17 sBPF cases it
**commits** a transaction that mainnet rejects; 21 more fail with a different error and 9 differ only in compute
units. Reproducer: sBPF case 4.
lean-svm-jit is LiteSVM-compatible by design, and LiteSVM 0.18.2 predates these features too.

### 10. System program and Associated Token Account

At `94c5a23`, 287 of 400 System cases are identical: the remaining ones fail on both but with a different error
(`Custom(1)`, ResultWithNegativeLamports, where Agave reports `Custom(0)`, AccountAlreadyInUse, in 72 cases;
`MaxSeedLengthExceeded` where Agave reports `Custom(0)` for a too-long seed, in 28). ATA: 0 of 300. On mainnet this stops Anchor programs that take the
Associated Token program as an account: 21 Pump.fun and `6Vo3245e…` instructions fail with
`InvalidProgramExecutable` (Anchor 3009, "Program account is not executable"). Fix open:
[aeyakovenko/lean-svm-jit#7](https://github.com/aeyakovenko/lean-svm-jit/pull/7).

## Asymmetric Research's Lean model (asymmetric-research/lean-svm) at `b74f415`

3,204 of 3,210 cases identical (99.8%): every case of every suite except 6 mainnet instructions. Program logs
are not compared (the model does not record them); 17 replayed mainnet transactions are skipped because the
harness's stand-in signers make them larger than a network packet, which the model refuses as the network does.
The driver runs the specification (`Svm.Spec`), the definitions the model's theorems are about.

This is the model lean-svm's compiler correctness proofs are stated against, so these results check the
foundation of those proofs against mainnet behavior.

### 11. Compute differs on one FLASHX path

6 instructions to `FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9` end in the same Anchor `ConstraintSeeds` error
(2006) on both, but Agave reports 17,196 units and the model 62,002. The difference, 44,806, is close to 30
`create_program_address` charges of 1,500, which points at program-address derivation. Not yet isolated.

## Lean Escrow

Lean Escrow (`escrow/Escrow.lean`) is the same on every runtime that can take its cases: 400 of 400 on lean-svm-jit
(both modes) and on Asymmetric Research's model, and 300 of 300 on Lean Client (its Reclaim cases skipped, above).
