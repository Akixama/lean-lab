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

// ---------------------------------------------------------------------------------------------
// Security lens: what a divergence would mean on a chain that ran the target runtime, not Agave.
//
// Watchtower's score says how often a runtime matches Agave. This says how much each *mismatch* matters.
// The dangerous ones are where the runtime is more permissive than mainnet, or where two runtimes would
// not agree on committed state: those let a crafted transaction do on the target's chain what the real
// network forbids, or split a chain that runs more than one implementation.

// A genuine runtime abort (out of memory, panic). NOT "no result" / "no output" / "gap", which mean the
// adapter could not hand the case to the runtime (oversized argument, unmodelled case) — those are counted
// as skips by the adapters, not security findings.
const CRASHED = /RuntimeCrashed|\bpanic|out of memory|\baborted\b/i;
const NOT_RUN = /no result|no output|^gap|ModelGap|WireRejected/i;

/**
 * Classify one divergence group by security impact, from Agave's outcome, the target's, and which fields
 * differ. Returns {class, severity (0 worst), title}.
 *
 *   commits-rejected  Agave rejects the transaction, the target commits it — a crafted transaction does
 *                     on the target's chain what mainnet would revert. The exploitable class.
 *   state-divergence  Both accept, but the committed accounts differ — two runtimes reach different bank
 *                     hashes on the same block, so a network running both forks or halts.
 *   crash             The target aborts (out of memory, panic) on a transaction Agave runs — any user can
 *                     craft it, so it is a denial-of-service lever against a validator.
 *   rejects-accepted  Agave accepts, the target rejects — valid transactions fail (liveness), not an attacker win.
 *   wrong-error       Both reject, different error — tooling and clients read the wrong reason; no state risk.
 *   cosmetic          Same outcome and state; only logs or compute differ.
 */
export function classify(reference, target, kinds = '') {
  const refOk = String(reference).startsWith('ok');
  const tgtOk = String(target).startsWith('ok');
  if (CRASHED.test(target)) return {class: 'crash', severity: 1, title: 'Target aborts on a transaction Agave runs (DoS)'};
  if (NOT_RUN.test(target) || NOT_RUN.test(reference)) return {class: 'not-run', severity: 4, title: 'The runtime was not given this case (skipped)'};
  if (!refOk && tgtOk) return {class: 'commits-rejected', severity: 0, title: 'Target commits a transaction Agave rejects'};
  if (refOk && tgtOk && /state/.test(kinds)) return {class: 'state-divergence', severity: 0, title: 'Runtimes commit different account state (consensus split)'};
  if (refOk && !tgtOk) return {class: 'rejects-accepted', severity: 2, title: 'Target rejects a transaction Agave accepts (liveness)'};
  if (!refOk && !tgtOk && /outcome|error/.test(kinds)) return {class: 'wrong-error', severity: 3, title: 'Both reject, different error'};
  return {class: 'cosmetic', severity: 4, title: 'Same outcome and state; logs or compute differ'};
}

/** True for the classes that let a crafted transaction misbehave or split a chain. */
export const isCritical = c => c === 'commits-rejected' || c === 'state-divergence';

