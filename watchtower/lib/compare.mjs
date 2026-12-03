// Comparison rules for adapters written in JavaScript; the same rules as the Rust runner.

const BUILTIN = ['', 'Custom(0)', 'InvalidArgument', 'InvalidInstructionData', 'InvalidAccountData', 'AccountDataTooSmall',
  'InsufficientFunds', 'IncorrectProgramId', 'MissingRequiredSignature', 'AccountAlreadyInitialized', 'UninitializedAccount',
  'NotEnoughAccountKeys', 'AccountBorrowFailed', 'MaxSeedLengthExceeded', 'InvalidSeeds', 'BorshIoError', 'AccountNotRentExempt',
  'UnsupportedSysvar', 'IllegalOwner', 'MaxAccountsDataAllocationsExceeded', 'InvalidRealloc', 'MaxInstructionTraceLengthExceeded',
  'BuiltinProgramsMustConsumeComputeUnits', 'InvalidAccountOwner', 'ArithmeticOverflow', 'Immutable', 'IncorrectAuthority'];

/** Map an error onto Agave's vocabulary: the error inside `InstructionError(i, _)`, decoded builtin codes. */
export function normalizeError(e) {
  let s = String(e).trim();
  const ix = s.match(/^InstructionError\(\d+,\s*(.*)\)$/);
  if (ix) s = ix[1];
  const custom = s.match(/^Custom\((\d+)\)$/);
  if (custom) {
    const n = BigInt(custom[1]), hi = Number(n >> 32n);
    if (hi && (n & 0xffffffffn) === 0n && hi < BUILTIN.length) return BUILTIN[hi];
  }
  return s;
}

/** Program-produced log lines only, as the Rust runner keeps them. */
export function programLogs(logs) {
  return logs.filter(l => /^Program (log|data|consumption|return):/.test(l));
}

/** Which aspects differ: outcome, error, state, logs, compute. */
export function differences(r, t) {
  const d = [];
  if ((r.outcome === 'ok') !== (t.outcome === 'ok')) d.push('outcome');
  else if (r.outcome !== t.outcome) d.push('error');
  if (JSON.stringify(r.accounts) !== JSON.stringify(t.accounts)) d.push('state');
  if (JSON.stringify(r.logs) !== JSON.stringify(t.logs)) d.push('logs');
  if (Number(r.computeUnits) !== Number(t.computeUnits)) d.push('compute');
  return d;
}

export const groupKey = (engine, diff, r, t) => [engine, diff.join('+'), r, t].join('\u0000');
