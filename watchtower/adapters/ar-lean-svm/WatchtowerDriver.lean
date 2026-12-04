import Svm.Spec

/-!
# Watchtower driver for Asymmetric Research's Lean model of the Solana runtime

Reads cases from standard input, one transaction each, and runs every one through `Svm.executeTxn`,
the specification itself (`Svm.Spec`): the definitions the model's theorems are about.

Input, one item per line:

    F <feature id prefix as a decimal u64> ...           once: the features that are on
    Y <address> <owner> <lamports> <data>                once per sysvar
    C <index>                                           a case begins
    T <signed transaction in the wire format>
    A <address> <owner> <lamports> <0|1 executable> <data>
    P <address> <path>                                  a program: an executable loader-v2 account whose
                                                        data is the ELF at <path> (read once, then cached)
    E                                                   run it

Addresses, owners, transactions and data are hex; empty data is `-`.

Output per case, between `@@case <index>` and `@@end`: `stage`, `error` (`repr`, or `-`), `units`
consumed, and `acct <address> <lamports> <owner> <data>` for every account of the transaction that it
changed (none if it failed).
-/

open Svm

def hexDigit (c : Char) : UInt8 :=
  if c.isDigit then (c.toNat - '0'.toNat).toUInt8 else (c.toNat - 'a'.toNat + 10).toUInt8

def unhex (s : String) : ByteArray := Id.run do
  if s == "-" then return ByteArray.empty
  let cs := s.toList.toArray
  let mut out := ByteArray.emptyWithCapacity (cs.size / 2)
  for i in [0:cs.size / 2] do
    out := out.push (hexDigit cs[2 * i]! * 16 + hexDigit cs[2 * i + 1]!)
  return out

def hexOf (b : ByteArray) : String := Id.run do
  if b.size == 0 then return "-"
  let digits := "0123456789abcdef".toList.toArray
  let mut out := ""
  for x in b.toList do
    out := out.push digits[x.toNat / 16]! |>.push digits[x.toNat % 16]!
  return out

def key! (s : String) : Pubkey := (Pubkey.ofBytes? (unhex s)).getD Pubkey.systemProgram

def stageName : TxnStage → String
  | .rejected => "rejected" | .noop => "noop" | .feesOnly => "feesOnly" | .executed => "executed"

structure Pending where
  index : String := ""
  tx : ByteArray := ByteArray.empty
  accounts : Std.HashMap ByteArray Account := {}

def runCase (features : FeatureSet) (sysvars : SysvarCache) (c : Pending) : IO Unit := do
  IO.println s!"@@case {c.index}"
  match Wire.verify c.tx with
  | .error e => IO.println s!"stage rejected\nerror wire: {repr e}\nunits 0"
  | .ok v =>
    let tx := v.txn
    let slot := match sysvars.clock with | some clock => clock.slot | none => 0
    let bank : Bank :=
      { features, slot, sysvars, epochStakes := .known 0 none
        blockhashQueue := #[(tx.recentBlockhash, 5000)]
        account := fun k => c.accounts[k.bytes]? }
    match executeTxn bank tx with
    | .error g => IO.println s!"stage gap\nerror gap: {repr g}\nunits 0"
    | .ok o =>
      IO.println s!"stage {stageName o.stage}"
      IO.println s!"error {match o.error with | some e => toString (repr e) | none => "-"}"
      IO.println s!"units {o.budget.unitLimit - o.computeUnitsLeft}"
      let done := o.stage == .executed && o.error.isNone
      for h : i in [0:o.keys.size] do
        let k := o.keys[i]
        let was := o.before.getD i emptyAccount
        let a := if done then o.after.getD i emptyAccount else was
        -- only what changed: the caller knows every account's state before
        if a.lamports != was.lamports || a.owner != was.owner || a.data != was.data then
          IO.println s!"acct {hexOf k.bytes} {a.lamports} {hexOf a.owner.bytes} {hexOf a.data}"
  IO.println "@@end"

def loaderV2 : Pubkey := key! "02a8f6914e88a16e395ae128948ffa695693376818dd47435221f3c600000000"

/-- Program ELFs read so far, by path. -/
initialize elfCache : IO.Ref (Std.HashMap String ByteArray) ← IO.mkRef {}

def elfAt (file : String) : IO ByteArray := do
  if let some b := (← elfCache.get)[file]? then return b
  let b ← IO.FS.readBinFile file
  elfCache.modify (·.insert file b)
  return b

partial def loop (h : IO.FS.Stream) (features : FeatureSet) (sysvars : SysvarCache) (c : Pending) : IO Unit := do
  let line ← h.getLine
  if line.isEmpty then return
  let f := ((String.ofList (line.toList.filter fun ch => ch != (Char.ofNat 10) && ch != (Char.ofNat 13))).splitOn " ").toArray
  match f[0]! with
  | "F" =>
    let fs := (f.toList.drop 1).filterMap fun p => p.toNat?.bind fun n => Feature.ofIdPrefix? n.toUInt64
    loop h (FeatureSet.ofList fs) sysvars c
  | "Y" => loop h features (sysvars.restoreOne (key! f[1]!) f[3]!.toNat! (unhex f[4]!)) c
  | "C" => loop h features sysvars { index := f[1]! }
  | "T" => loop h features sysvars { c with tx := unhex f[1]! }
  | "A" =>
    let a : Account := { lamports := f[3]!.toNat!, data := unhex f[5]!, owner := key! f[2]!, executable := f[4]! == "1" }
    loop h features sysvars { c with accounts := if a.lamports == 0 then c.accounts else c.accounts.insert (unhex f[1]!) a }
  | "P" =>
    let elf ← elfAt f[2]!
    let a : Account := { lamports := 1, data := elf, owner := loaderV2, executable := true }
    loop h features sysvars { c with accounts := c.accounts.insert (unhex f[1]!) a }
  | "E" =>
    runCase features sysvars c
    (← IO.getStdout).flush
    loop h features sysvars {}
  | _ => loop h features sysvars c

def main : IO Unit := do
  loop (← IO.getStdin) (FeatureSet.ofList []) {} {}
