import LeanSVM
open LeanSVM
namespace Examples.HuntStackRepro

/-- A pure loop over `Option UInt64`. It never touches memory. -/
def sumOptLoop (n : UInt64) (acc : Option UInt64) : Option UInt64 :=
  if n == 0 then acc
  else
    let nextAcc := match acc with
      | none => some n
      | some s => some (s + n)
    sumOptLoop (n - 1) nextAcc
termination_by n.toNat
decreasing_by
  have hne : n.toNat ≠ 0 := by
    intro h
    have hn : n = 0 := UInt64.eq_of_toBitVec_eq (BitVec.eq_of_toNat_eq h)
    subst hn
    simp_all
  have hsub : (n - 1).toNat = n.toNat - 1 := by
    rw [UInt64.toNat_sub_of_le]
    · rfl
    · exact UInt64.le_iff_toNat_le.mpr (Nat.succ_le_of_lt (Nat.pos_of_ne_zero hne))
  omega

@[noinline] def unreachableHelper (acc : AccountView) (v : UInt64) : SolanaM Unit := do
  AccountView.writeDataU64 acc 0 (v + 1)
  AccountView.writeDataU64 acc 8 (v + 2)
  AccountView.writeDataU64 acc 16 (v + 3)
  AccountView.writeDataU64 acc 24 (v + 4)

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (outAcc, ix, _progId) ← Input.parse1 input
  let u0 ← loadU8 ix.ptr 24
  if u0.toUInt64 > 500 then
    unreachableHelper outAcc u0.toUInt64
  else
    let natSeed ← loadU64 ix.ptr 26
    let div64In ← loadU64 ix.ptr 34
    let div32In : UInt32 := div64In.toUInt32
    let q32 : UInt32 := (1000 : UInt32) / div32In
    let r32 : UInt32 := (1000 : UInt32) % div32In
    AccountView.writeDataU64 outAcc 48 ((q32 ^^^ r32).toUInt64)
    let cmpBufA ← stackAlloc 32
    memset cmpBufA 0xFF 32
    let loopRes := match sumOptLoop natSeed none with
      | none => 999
      | some s => s
    AccountView.writeDataU64 outAcc 240 loopRes

end Examples.HuntStackRepro
