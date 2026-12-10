import LeanSVM
open LeanSVM
namespace Examples.HuntSetAuth

/-- One CPI: SPL Token `SetAuthority(MintTokens, None)` on `mint`, signed by its current authority. -/
def entrypoint (input : Ptr) : SolanaM Unit := do
  let (mint, auth, tokProg, _ix, _progId) ← Input.parse3 input
  let buf ← stackAlloc 192
  let metas := buf + 40
  let infos := buf + 72
  let data  := buf + 184
  storeU8 data 0 6 -- SetAuthority
  storeU8 data 1 0 -- AuthorityType::MintTokens
  storeU8 data 2 0 -- new authority: None
  LeanSVM.CPI.writeMeta metas        mint 1 0
  LeanSVM.CPI.writeMeta (metas + 16) auth 0 1
  LeanSVM.CPI.writeAccountInfo infos        mint
  LeanSVM.CPI.writeAccountInfo (infos + 56) auth
  LeanSVM.CPI.writeInstruction buf (AccountView.keyPtr tokProg) metas 2 data 3
  let rc ← sysInvokeSignedC buf infos 2 0 0
  SolanaM.require (rc == 0) rc

end Examples.HuntSetAuth
