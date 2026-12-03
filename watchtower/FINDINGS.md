# Watchtower findings, 3 December 2026

Reference: Agave 4.3 (LiteSVM 0.18.2) with every feature live on mainnet-beta at slot 477,131,709
(`watchtower/reference/mainnet-features.json`). Feature activation slots below are read from the feature
accounts on mainnet. Every finding has reproducers in the commit's result file under `watchtower/results/`.

## Lean Client (MidTermDev/lean-Solana-client) at `25ba439`

2,312 of 2,550 cases identical (90.7%). Every Lean-compiled program in the corpus is identical (750 of 750).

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

### 4. Lamport amounts of 20 digits are refused

`RunProgram.number` (`client/RunProgram.lean:66`) rejects strings longer than 19 digits. Balances from 10^19 to
2^64 − 1 are valid. That affects 55 token cases whose accounts hold `u64::MAX − 5` lamports.

### Not a finding: Lean Client is ahead of LiteSVM

Lean Client already runs mainnet's new program-input ABI: `virtual_address_space_adjustments` (slot
473,472,000), `account_data_direct_mapping` (slot 473,904,000) and `direct_account_pointers_in_program_input`
(slot 476,064,000). Against LiteSVM 0.18.2's own feature list it scored 179 of 300 on sBPF. Against mainnet's
features it scores 224, and every remaining sBPF divergence is finding 2 except two cases.

## lean-svm-jit (aeyakovenko/lean-svm-jit) at `78c404a`

1,881 of 2,550 cases identical (73.8%), the same in eager and lazy modes.

### 5. The program-input ABI is the one from before slot 473,904,000

None of the three ABI features above are implemented. With account data mapped directly, a store past the end of
a writable account's data fails with `InvalidRealloc`, and a read past the end of a read-only account's data fails
with `AccountDataTooSmall`. lean-svm-jit treats the 10 KiB realloc padding as ordinary memory. In 17 sBPF cases it
**commits** a transaction that mainnet rejects; 21 more fail with a different error and 9 differ only in compute
units. Reproducer: sBPF case 4.
lean-svm-jit is LiteSVM-compatible by design, and LiteSVM 0.18.2 predates these features too.

### 6. System program and Associated Token Account

78 of 400 System cases and 0 of 300 ATA cases identical. Fix open:
[aeyakovenko/lean-svm-jit#7](https://github.com/aeyakovenko/lean-svm-jit/pull/7).
