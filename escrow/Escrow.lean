/-
  Examples.Escrow — Lean Escrow, a SOL escrow written in Lean 4 and compiled to sBPF with lean-svm.

  A payer locks SOL for a payee until a deadline. The payer releases it to the payee; the payee can
  refund it to the payer at any time; after the deadline the payer can take it back. Nobody else can
  move it, and it can only ever go to the two parties written into the escrow when it was opened.

  Escrow account (owned by this program, 88 bytes):
    [0..32]   payer     : Pubkey
    [32..64]  payee     : Pubkey
    [64..72]  amount    : u64   lamports the payee is owed on release
    [72..80]  deadline  : u64   Unix seconds after which the payer may reclaim
    [80]      state     : u8    0 = empty, 1 = open
  The client creates the account (System CreateAccount, owner = this program, 88 bytes) funded with
  the rent-exempt minimum plus `amount`, and opens it in the same transaction.

  Instructions:
    0 Open    [0, amount:u64, deadline:u64]   accounts: payer (signer), escrow (writable), payee
    1 Release [1]                             accounts: payer (signer, writable), escrow (writable), payee (writable)
                                              payee gets `amount`, payer gets the rest (the rent) back
    2 Refund  [2]                             accounts: payee (signer), escrow (writable), payer (writable)
                                              payer gets everything back
    3 Reclaim [3]                             accounts: payer (signer, writable), escrow (writable)
                                              only once the clock has reached the deadline
  Every exit closes the escrow: its lamports go to zero and its data is cleared.
-/
import LeanSVM

open LeanSVM

namespace Examples.Escrow

abbrev offPayer    : UInt64 := 0
abbrev offPayee    : UInt64 := 32
abbrev offAmount   : UInt64 := 64
abbrev offDeadline : UInt64 := 72
abbrev offState    : UInt64 := 80
abbrev escrowSize  : UInt64 := 88

/-- Custom error 1: the account is not the party recorded in the escrow. -/
abbrev errNotParty      : UInt64 := Err.custom 1
/-- Custom error 2: `Reclaim` before the deadline. -/
abbrev errBeforeDeadline : UInt64 := Err.custom 2

/-- Move `amount` lamports from `src` to `dst` (checked: no underflow, no overflow). -/
@[inline] def pay (src dst : AccountView) (amount : UInt64) : SolanaM Unit := do
  let srcBal ← AccountView.lamports src
  let newSrc ← checkedSub64 srcBal amount Err.insufficientFunds
  let dstBal ← AccountView.lamports dst
  let newDst ← checkedAdd64 dstBal amount
  AccountView.setLamports src newSrc
  AccountView.setLamports dst newDst

/-- Move every lamport of `src` to `dst`. -/
@[inline] def drainTo (src dst : AccountView) : SolanaM Unit := do
  let all ← AccountView.lamports src
  let dstBal ← AccountView.lamports dst
  let newDst ← checkedAdd64 dstBal all
  AccountView.setLamports src 0
  AccountView.setLamports dst newDst

/-- The escrow is writable, ours, the right size and open. -/
@[noinline] def checkOpen (escrow : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← AccountView.isWritable escrow) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr escrow) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen escrow) == escrowSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 escrow offState) == 1) Err.uninitializedAccount

/-- `who` is the party recorded at `off` in the escrow. -/
@[noinline] def requireParty (escrow who : AccountView) (off : UInt64) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.dataPtr escrow + off) (AccountView.keyPtr who)) errNotParty

/-- Clear all 88 bytes of the escrow's data (11 words), so it can never be used again. -/
@[noinline] def closeEscrow (escrow : AccountView) : SolanaM Unit := do
  AccountView.writeDataU64 escrow 0 0
  AccountView.writeDataU64 escrow 8 0
  AccountView.writeDataU64 escrow 16 0
  AccountView.writeDataU64 escrow 24 0
  AccountView.writeDataU64 escrow 32 0
  AccountView.writeDataU64 escrow 40 0
  AccountView.writeDataU64 escrow 48 0
  AccountView.writeDataU64 escrow 56 0
  AccountView.writeDataU64 escrow 64 0
  AccountView.writeDataU64 escrow 72 0
  AccountView.writeDataU64 escrow 80 0

@[noinline] def handleOpen (payer escrow payee : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (← AccountView.isSigner payer) Err.missingRequiredSignature
  SolanaM.require (ixLen >= 17) Err.invalidInstructionData
  SolanaM.require (← AccountView.isWritable escrow) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr escrow) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen escrow) == escrowSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 escrow offState) == 0) Err.accountAlreadyInitialized
  SolanaM.require (!(← pubkeyEq (AccountView.keyPtr payer) (AccountView.keyPtr payee))) Err.invalidArgument
  SolanaM.require (!(← pubkeyEq (AccountView.keyPtr escrow) (AccountView.keyPtr payee))) Err.invalidArgument
  SolanaM.require (!(← pubkeyEq (AccountView.keyPtr escrow) (AccountView.keyPtr payer))) Err.invalidArgument
  let amount   ← loadU64 ixPtr 1
  let deadline ← loadU64 ixPtr 9
  SolanaM.require (amount > 0) Err.invalidArgument
  SolanaM.require ((← AccountView.lamports escrow) >= amount) Err.insufficientFunds
  pubkeyCopy (AccountView.dataPtr escrow + offPayer) (AccountView.keyPtr payer)
  pubkeyCopy (AccountView.dataPtr escrow + offPayee) (AccountView.keyPtr payee)
  AccountView.writeDataU64 escrow offAmount amount
  AccountView.writeDataU64 escrow offDeadline deadline
  AccountView.writeDataU8 escrow offState 1
  log "lean-escrow: opened"

@[noinline] def handleRelease (payer escrow payee : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← AccountView.isSigner payer) Err.missingRequiredSignature
  checkOpen escrow progId
  requireParty escrow payer offPayer
  requireParty escrow payee offPayee
  SolanaM.require (← AccountView.isWritable payer) Err.invalidAccountData
  SolanaM.require (← AccountView.isWritable payee) Err.invalidAccountData
  let amount ← AccountView.readDataU64 escrow offAmount
  pay escrow payee amount
  drainTo escrow payer
  closeEscrow escrow
  log "lean-escrow: released"

@[noinline] def handleRefund (payee escrow payer : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← AccountView.isSigner payee) Err.missingRequiredSignature
  checkOpen escrow progId
  requireParty escrow payee offPayee
  requireParty escrow payer offPayer
  SolanaM.require (← AccountView.isWritable payer) Err.invalidAccountData
  drainTo escrow payer
  closeEscrow escrow
  log "lean-escrow: refunded"

/-- Unix seconds from the Clock sysvar. -/
@[inline] def unixTime : SolanaM UInt64 := do
  let buf ← stackAlloc 40
  let rc ← getClock buf
  SolanaM.require (rc == 0) Err.unsupportedSysvar
  loadU64 buf 32

@[noinline] def handleReclaim (payer escrow : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← AccountView.isSigner payer) Err.missingRequiredSignature
  checkOpen escrow progId
  requireParty escrow payer offPayer
  SolanaM.require (← AccountView.isWritable payer) Err.invalidAccountData
  let deadline ← AccountView.readDataU64 escrow offDeadline
  let now ← unixTime
  SolanaM.require (now >= deadline) errBeforeDeadline
  drainTo escrow payer
  closeEscrow escrow
  log "lean-escrow: reclaimed"

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  SolanaM.require (n >= 2) Err.notEnoughAccountKeys
  let op ← loadU8 ix.ptr 0
  let a1 ← AccountView.nextCursor a0
  if op == 3 then
    handleReclaim a0 a1 progId
  else
    SolanaM.require (n >= 3) Err.notEnoughAccountKeys
    let a2 ← AccountView.nextCursor a1
    if op == 0 then handleOpen a0 a1 a2 progId ix.ptr ix.len
    else if op == 1 then handleRelease a0 a1 a2 progId
    else if op == 2 then handleRefund a0 a1 a2 progId
    else SolanaM.fail Err.invalidInstructionData

/-! ### What is proved (kernel-checked, no `sorry`)

These are statements about the functions above, over lean-svm's model of the program's memory
(`SolanaM.runEntry`); lean-svm's certified compiler relates that model to the emitted sBPF. -/

/-- Releasing, refunding or reclaiming needs the right signature: with the signer flag of the account
in the payer's position clear, `Release` fails with `MissingRequiredSignature` and changes nothing. -/
theorem release_requires_payer_signature (payer escrow payee progId : UInt64) (s : SvmState)
    (h : s.readU8 (payer + ABI.accIsSignerOffset) = 0) :
    SolanaM.runEntry (handleRelease payer escrow payee progId) s = (Err.missingRequiredSignature, s) := by
  unfold SolanaM.runEntry handleRelease AccountView.isSigner SolanaM.require SolanaM.fail rawLoadU8
  simp [Bind.bind, Pure.pure, SolanaM.bind, SolanaM.pure, h]

/-- Only the payee can refund: without the payee's signature `Refund` fails and changes nothing. -/
theorem refund_requires_payee_signature (payee escrow payer progId : UInt64) (s : SvmState)
    (h : s.readU8 (payee + ABI.accIsSignerOffset) = 0) :
    SolanaM.runEntry (handleRefund payee escrow payer progId) s = (Err.missingRequiredSignature, s) := by
  unfold SolanaM.runEntry handleRefund AccountView.isSigner SolanaM.require SolanaM.fail rawLoadU8
  simp [Bind.bind, Pure.pure, SolanaM.bind, SolanaM.pure, h]

/-- Only the payer can reclaim: without the payer's signature `Reclaim` fails and changes nothing. -/
theorem reclaim_requires_payer_signature (payer escrow progId : UInt64) (s : SvmState)
    (h : s.readU8 (payer + ABI.accIsSignerOffset) = 0) :
    SolanaM.runEntry (handleReclaim payer escrow progId) s = (Err.missingRequiredSignature, s) := by
  unfold SolanaM.runEntry handleReclaim AccountView.isSigner SolanaM.require SolanaM.fail rawLoadU8
  simp [Bind.bind, Pure.pure, SolanaM.bind, SolanaM.pure, h]

/-- Paying the payee moves exactly `amount`: the escrow loses it, the payee gains it, and the total is
unchanged. -/
theorem pay_moves_exactly_amount (src dst amount : UInt64) (s : SvmState)
    (hdisj : (src + ABI.accLamportsOffset) + 8 ≤ (dst + ABI.accLamportsOffset) ∨
             (dst + ABI.accLamportsOffset) + 8 ≤ (src + ABI.accLamportsOffset))
    (ha : src + ABI.accLamportsOffset ≤ 0xFFFFFFFFFFFFFFF7)
    (hb : dst + ABI.accLamportsOffset ≤ 0xFFFFFFFFFFFFFFF7)
    (hsuff : s.readU64 (src + ABI.accLamportsOffset) ≥ amount)
    (hnoovf : s.readU64 (dst + ABI.accLamportsOffset) + amount ≥ s.readU64 (dst + ABI.accLamportsOffset)) :
    let (code, s') := SolanaM.runEntry (pay src dst amount) s
    code = 0 ∧
      s'.readU64 (src + ABI.accLamportsOffset) = s.readU64 (src + ABI.accLamportsOffset) - amount ∧
      s'.readU64 (dst + ABI.accLamportsOffset) = s.readU64 (dst + ABI.accLamportsOffset) + amount := by
  unfold SolanaM.runEntry pay
  unfold AccountView.lamports AccountView.setLamports
  unfold checkedSub64 checkedAdd64 SolanaM.require SolanaM.fail
  unfold rawLoadU64 rawStoreU64
  simp only [Bind.bind, Pure.pure, SolanaM.bind, SolanaM.pure, hsuff, hnoovf, decide_true, ↓reduceIte]
  have hdisjSym :
      (dst + ABI.accLamportsOffset) + 8 ≤ (src + ABI.accLamportsOffset) ∨
      (src + ABI.accLamportsOffset) + 8 ≤ (dst + ABI.accLamportsOffset) := hdisj.symm
  rw [SvmState.readU64_writeU64_disjoint _ _ _ _ hdisjSym hb ha,
      SvmState.readU64_writeU64_same, SvmState.readU64_writeU64_same]
  exact ⟨trivial, rfl, rfl⟩

/-- Closing the escrow empties it into `dst` and conserves lamports: afterwards the escrow holds 0 and
`dst` holds what both held before. -/
theorem drain_empties_and_conserves (src dst : UInt64) (s : SvmState)
    (hdisj : (src + ABI.accLamportsOffset) + 8 ≤ (dst + ABI.accLamportsOffset) ∨
             (dst + ABI.accLamportsOffset) + 8 ≤ (src + ABI.accLamportsOffset))
    (ha : src + ABI.accLamportsOffset ≤ 0xFFFFFFFFFFFFFFF7)
    (hb : dst + ABI.accLamportsOffset ≤ 0xFFFFFFFFFFFFFFF7)
    (hnoovf : s.readU64 (dst + ABI.accLamportsOffset) + s.readU64 (src + ABI.accLamportsOffset) ≥
              s.readU64 (dst + ABI.accLamportsOffset)) :
    let (code, s') := SolanaM.runEntry (drainTo src dst) s
    code = 0 ∧
      s'.readU64 (src + ABI.accLamportsOffset) = 0 ∧
      s'.readU64 (dst + ABI.accLamportsOffset) =
        s.readU64 (dst + ABI.accLamportsOffset) + s.readU64 (src + ABI.accLamportsOffset) := by
  unfold SolanaM.runEntry drainTo
  unfold AccountView.lamports AccountView.setLamports
  unfold checkedAdd64 SolanaM.require SolanaM.fail
  unfold rawLoadU64 rawStoreU64
  simp only [Bind.bind, Pure.pure, SolanaM.bind, SolanaM.pure, hnoovf, decide_true, ↓reduceIte]
  have hdisjSym :
      (dst + ABI.accLamportsOffset) + 8 ≤ (src + ABI.accLamportsOffset) ∨
      (src + ABI.accLamportsOffset) + 8 ≤ (dst + ABI.accLamportsOffset) := hdisj.symm
  rw [SvmState.readU64_writeU64_disjoint _ _ _ _ hdisjSym hb ha,
      SvmState.readU64_writeU64_same, SvmState.readU64_writeU64_same]
  exact ⟨trivial, rfl, rfl⟩

/-- A drain that would overflow the destination fails with `ArithmeticOverflow` and changes nothing. -/
theorem drain_rejects_overflow (src dst : UInt64) (s : SvmState)
    (hovf : s.readU64 (dst + ABI.accLamportsOffset) + s.readU64 (src + ABI.accLamportsOffset) <
            s.readU64 (dst + ABI.accLamportsOffset)) :
    SolanaM.runEntry (drainTo src dst) s = (Err.arithmeticOverflow, s) := by
  unfold SolanaM.runEntry drainTo
  unfold AccountView.lamports AccountView.setLamports
  unfold checkedAdd64 SolanaM.require SolanaM.fail
  unfold rawLoadU64 rawStoreU64
  have hnot : ¬ (s.readU64 (dst + ABI.accLamportsOffset) + s.readU64 (src + ABI.accLamportsOffset) ≥
                 s.readU64 (dst + ABI.accLamportsOffset)) := fun hge =>
    Nat.not_lt_of_ge (UInt64.le_iff_toNat_le.mp hge) (UInt64.lt_iff_toNat_lt.mp hovf)
  simp only [Bind.bind, SolanaM.bind, hnot, decide_false, Bool.false_eq_true, ↓reduceIte]

end Examples.Escrow
