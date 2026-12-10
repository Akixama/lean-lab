import LeanSVM
open LeanSVM
namespace Examples.HuntCpiFail

/-- One SPL Token `Transfer` of `amount` (instruction data), then the CPI's return code is written to
    `out`. The program never fails on its own. -/
def entrypoint (input : Ptr) : SolanaM Unit := do
  let (src, dst, owner, out, tokProg, ix, _progId) ← Input.parse5 input
  SolanaM.require (ix.len == 8) Err.invalidInstructionData
  let amount ← loadU64 ix.ptr 0
  let buf ← stackAlloc 272
  let metas := buf + 40
  let infos := buf + 88
  let data  := buf + 256
  storeU8  data 0 3 -- Transfer
  storeU64 data 1 amount
  LeanSVM.CPI.writeMeta metas        src   1 0
  LeanSVM.CPI.writeMeta (metas + 16) dst   1 0
  LeanSVM.CPI.writeMeta (metas + 32) owner 0 1
  LeanSVM.CPI.writeAccountInfo infos         src
  LeanSVM.CPI.writeAccountInfo (infos + 56)  dst
  LeanSVM.CPI.writeAccountInfo (infos + 112) owner
  LeanSVM.CPI.writeInstruction buf (AccountView.keyPtr tokProg) metas 3 data 9
  let rc ← sysInvokeSignedC buf infos 3 0 0
  AccountView.writeDataU64 out 0 rc

end Examples.HuntCpiFail
