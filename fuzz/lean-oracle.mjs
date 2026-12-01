// Lean specification oracle: evaluates the program's own `entrypoint` definition, the exact definition
// the theorems are stated about, with `SolanaM.runEntry` over the serialized input buffer. No sBPF,
// no compiler: this is what the source means in lean-svm's SvmState model.
import {serializeInput, segments, base58, PROGRAM_KEY} from './abi.mjs';

export const INPUT_BASE = 0x400000000n;

// `callerProgramId`: newer lean-svm models (with CPI PDA-signer checks) carry the executing program's
// ID in SvmState; set it so signer seeds derive against the same program ID the runtimes use.
export function harnessSource(module, program, {callerProgramId = false} = {}) {
  const caller = callerProgramId ? `, callerProgramId := [${[...PROGRAM_KEY].join(', ')}]` : '';
  return `import LeanSVM
import Examples.${module}
open LeanSVM

def hexNibble (c : Char) : UInt8 :=
  if c.isDigit then (c.toNat - '0'.toNat).toUInt8 else (c.toNat - 'a'.toNat + 10).toUInt8

def writeHex (buf : ByteArray) (off : Nat) (hex : String) : ByteArray := Id.run do
  let cs := hex.toList.toArray
  let mut b := buf
  for i in [0:cs.size / 2] do
    b := b.set! (off + i) ((hexNibble cs[2*i]!) * 16 + hexNibble cs[2*i+1]!)
  return b

def toHex (bs : List UInt8) : String :=
  String.join (bs.map fun b => String.ofList [Nat.digitChar (b.toNat / 16), Nat.digitChar (b.toNat % 16)])

def runCase (id : String) (buf : ByteArray) (accs : List Nat) : IO Unit := do
  let base : UInt64 := ${INPUT_BASE}
  let size := buf.size.toUInt64
  let s : SvmState := { mem := fun a => if a >= base && a - base < size then buf.get! (a - base).toNat else 0${caller} }
  let (code, s') := SolanaM.runEntry (Examples.${program}.entrypoint base) s
  IO.println s!"case {id} code {code}"
  for off in accs do
    let p := base + off.toUInt64
    let dlen := s'.readU64 (p + 80)
    IO.println s!"acc {off} {s'.readU64 (p + 72)} {toHex (s'.readBytes (p + 40) 32)} {if dlen > 20480 then "!" else toHex (s'.readBytes (p + 88) dlen.toNat)}"
  for l in s'.logs do IO.println s!"log {l}"
  IO.println "end"

def main (args : List String) : IO Unit := do
  let lines := (← IO.FS.lines args[0]!).toList
  let mut id := ""
  let mut buf := ByteArray.empty
  let mut accs : List Nat := []
  for line in lines do
    match line.splitOn " " with
    | ["case", i, n] => id := i; buf := ByteArray.mk (Array.replicate n.toNat! 0); accs := []
    | ["seg", o, h] => buf := writeHex buf o.toNat! h
    | ["acc", o] => accs := accs ++ [o.toNat!]
    | ["run"] => runCase id buf accs
    | _ => pure ()
`;
}

/** Text the harness reads: one block per case. */
export function casesText(cases) {
  return cases.map(c => {
    const {buffer, headers} = serializeInput(c.accounts, c.instruction);
    return [`case ${c.id} ${buffer.length}`, ...segments(buffer).map(([o, h]) => `seg ${o} ${h}`),
      ...headers.map(h => `acc ${h.offset}`), 'run'].join('\n');
  }).join('\n') + '\n';
}

// Builtin ProgramError names by code >> 32, as Agave's InstructionError.
export const BUILTIN = [null, 'Custom(0)', 'InvalidArgument', 'InvalidInstructionData', 'InvalidAccountData',
  'AccountDataTooSmall', 'InsufficientFunds', 'IncorrectProgramId', 'MissingRequiredSignature',
  'AccountAlreadyInitialized', 'UninitializedAccount', 'NotEnoughAccountKeys', 'AccountBorrowFailed',
  'MaxSeedLengthExceeded', 'InvalidSeeds', 'BorshIoError', 'AccountNotRentExempt', 'UnsupportedSysvar',
  'IllegalOwner', 'MaxAccountsDataAllocationsExceeded', 'InvalidRealloc', 'MaxInstructionTraceLengthExceeded',
  'BuiltinProgramsMustConsumeComputeUnits', 'InvalidAccountOwner', 'ArithmeticOverflow', 'Immutable',
  'IncorrectAuthority'];

/** Decode a raw u64 program return code exactly as Agave's `InstructionError::from(u64)`. */
export function decodeReturnCode(code) {
  const n = BigInt(code);
  if (n === 0n) return null;
  if (n >> 32n === 0n) return `Custom(${n})`;
  if ((n & 0xffffffffn) !== 0n) return 'InvalidError';
  return BUILTIN[Number(n >> 32n)] || 'InvalidError';
}

/** Parse harness output into one report per case, in the same shape as the native runners. */
export function parseOracle(output, cases) {
  const reports = new Map();
  let current = null;
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^case (\S+) code (\d+)$/);
    if (m) { current = {engine: 'lean-spec', code: m[2], outcome: m[2] === '0' ? 'success' : 'rejected', error: decodeReturnCode(m[2]), logs: [], offsets: []}; reports.set(m[1], current); continue; }
    if (!current) continue;
    const a = line.match(/^acc (\d+) (\d+) ([0-9a-f]{64}) (\S*)$/);
    if (a) { current.offsets.push({offset: Number(a[1]), lamports: a[2], owner: base58(Buffer.from(a[3], 'hex')), data: a[4] === '!' ? null : a[4]}); continue; }
    if (line.startsWith('log ')) current.logs.push(line.slice(4));
  }
  return cases.map(c => {
    const r = reports.get(String(c.id));
    if (!r) return null;
    const {headers} = serializeInput(c.accounts, c.instruction);
    const accounts = headers.map(h => {
      const o = r.offsets.find(x => x.offset === h.offset);
      return {name: h.name, exists: true, lamports: o?.lamports ?? null, data: o?.data ?? null, owner: o?.owner ?? null};
    });
    return {engine: 'lean-spec', outcome: r.outcome, error: r.error, rawCode: r.code, logs: r.logs, accounts, computeUnits: null};
  });
}
