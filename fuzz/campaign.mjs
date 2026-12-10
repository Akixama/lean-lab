// Differential fuzz campaign over five executions of one program:
//   lean-spec  - the Lean definition itself (SolanaM.runEntry), the object the theorems describe
//   leansol    - the compiled sBPF binary in the Lean runtime
//   litesvm    - the same binary in Agave's runtime (LiteSVM)
//   jit-eager / jit-lazy - the same binary in lean-svm-jit, both modes
// Every disagreement gets a signature (which engines split on which field); cases with the same
// signature are one finding. Known, already-explained differences are tagged, not hidden.
import {BUILTIN, decodeReturnCode} from './lean-oracle.mjs';
import {generators, rng, simplifications, complexity, volatileData} from './generate.mjs';

// litesvm-opt: the default (peephole-optimized) build in LiteSVM, next to the certified build (fuzz/hunt.mjs).
export const ENGINES = ['lean-spec', 'leansol', 'litesvm', 'jit-eager', 'jit-lazy', 'litesvm-opt'];

/** One error vocabulary for all engines (Agave's InstructionError names). */
export function canonicalError(error) {
  if (!error) return {name: null, raw: false};
  let e = String(error).replace(/^InstructionError\(\d+, (.*)\)$/, '$1').replace(/^Builtin\((.*)\)$/, '$1');
  const custom = e.match(/^Custom\((\d+)\)$/);
  // A builtin code passed through undecoded stays distinct; classify() recognizes it.
  if (custom && BigInt(custom[1]) >> 32n !== 0n) return {name: e, raw: true, decoded: decodeReturnCode(custom[1])};
  // leansol prints builtin errors in Lean's camelCase (Err.insufficientFunds); match Agave's casing.
  const builtin = BUILTIN.find(b => b && b.toLowerCase() === e.toLowerCase());
  return {name: builtin || e, raw: false};
}

function partition(values) {
  const groups = new Map();
  for (const [engine, value] of values) {
    const key = JSON.stringify(value);
    if (!groups.has(key)) groups.set(key, {value, engines: []});
    groups.get(key).engines.push(engine);
  }
  return [...groups.values()];
}

const describe = groups => groups.map(g => g.engines.join('+')).sort().join(' | ');

/**
 * Compare five reports for one case. On a rejected run the runtime discards account writes, but the
 * pure Lean model returns the partially written state, so state is compared only for successful runs
 * of lean-spec, and as-is between the runtimes.
 */
export function compareCase(reports, mask = {}) {
  const masked = (name, hex) => { let h = hex; for (const [a, b] of mask[name] || []) if (h && h.length >= 2 * b) h = h.slice(0, 2 * a) + '..'.repeat(b - a) + h.slice(2 * b); return h; };
  const present = ENGINES.filter(e => reports[e]);
  const diffs = [];
  const field = (name, get, engines = present) => {
    const groups = partition(engines.map(e => [e, get(reports[e], e)]));
    if (groups.length > 1) diffs.push({field: name, split: describe(groups), groups});
  };
  field('outcome', r => r.outcome);
  field('error', r => canonicalError(r.error).name);
  field('program logs', r => r.outcome === 'success' ? r.logs : null);
  const names = [...new Set(present.flatMap(e => reports[e].accounts.map(a => a.name)))];
  const stateEngines = present.filter(e => e !== 'lean-spec' || reports[e].outcome === 'success');
  for (const name of names) {
    field(`${name}.state`, r => {
      const a = r.accounts.find(x => x.name === name);
      return a && a.exists !== false ? {lamports: a.lamports, data: masked(name, a.data), owner: a.owner} : 'absent';
    }, stateEngines);
  }
  if (reports['jit-eager'] && reports['jit-lazy'] && reports['jit-eager'].computeUnits !== reports['jit-lazy'].computeUnits)
    diffs.push({field: 'compute units', split: 'jit-eager | jit-lazy', groups: []});
  return diffs;
}

/** Explain differences that are already understood, so new ones stand out. */
export function classify(diff, reports, c) {
  // Every runtime stopped for running out of compute units. The Lean model has no compute meter,
  // so it runs to completion; runtimes name the failure differently.
  const outOfCompute = e => /OutOfCompute|compute budget exceeded|ComputationalBudgetExceeded|ProgramFailedToComplete/.test(e || '');
  const runtimes = ENGINES.filter(e => e !== 'lean-spec' && reports[e]);
  if (runtimes.length && runtimes.every(e => reports[e].outcome === 'rejected' && outOfCompute(reports[e].error))
      && runtimes.some(e => /OutOfCompute|compute budget exceeded/.test(reports[e].error)))
    return {known: true, label: 'Compute budget exhausted in every runtime; the Lean model has no compute meter', ref: null};
  // Every engine passed the program's own checks and failed inside a cross-program call. The harness
  // installs no real callee programs or token accounts, so each runner fails that call its own way.
  // Programs report their own errors as builtin codes (n << 32), so this never covers a disagreement
  // about the program's checks.
  const cpiStage = e => /not loaded|UnsupportedProgramId/.test(e) || (/^Custom\((\d+)\)$/.test(e) && BigInt(e.match(/\d+/)[0]) < (1n << 32n));
  if (diff.field === 'error' && ENGINES.every(e => !reports[e] || (reports[e].outcome === 'rejected' && cpiStage(canonicalError(reports[e].error).name))))
    return {known: true, label: 'Reached a cross-program call; callee programs and token accounts are not installed in the harness, so each runner fails the call differently', ref: null};
  // A zero-lamport account cannot hold data or a program owner on chain; Agave loads it as an empty
  // system account while the other engines take the supplied bytes literally.
  const ghost = c?.accounts.some(a => a.lamports === '0' && (a.owner !== 'system' || a.data));
  const litesvmAlone = diff.groups.some(g => g.engines.length === 1 && g.engines[0] === 'litesvm');
  if (ghost && litesvmAlone && (['outcome', 'error', 'program logs'].includes(diff.field) || diff.field.endsWith('.state')))
    return {known: true, label: 'Zero-lamport input account with data or owner: Agave loads it as an empty system account (not a reachable on-chain state)', ref: null};
  // Agave refuses a transaction that leaves an account below the rent minimum; the Lean model has no
  // rent, so the program itself succeeded there. Every runtime agrees.
  const rentRefused = e => /InsufficientFundsForRent/.test(e || '');
  if (runtimes.length && runtimes.every(e => reports[e].outcome === 'rejected' && rentRefused(reports[e].error)) && reports['lean-spec']?.outcome === 'success')
    return {known: true, label: 'Agave refuses an account left below the rent minimum; the Lean model has no rent', ref: null};
  if (diff.field === 'error') {
    const jit = ['jit-eager', 'jit-lazy'].filter(e => reports[e] && canonicalError(reports[e].error).raw);
    const decoded = jit.map(e => canonicalError(reports[e].error).decoded);
    const rest = diff.groups.filter(g => !g.engines.some(e => jit.includes(e)));
    if (jit.length && rest.length === 1 && decoded.every(d => d === rest[0].value)
        && diff.groups.every(g => g === rest[0] || g.engines.every(e => jit.includes(e))))
      return {known: true, label: 'lean-svm-jit reports builtin errors as raw Custom(n << 32)', ref: 'https://github.com/aeyakovenko/lean-svm-jit/pull/3'};
  }
  if (diff.field.endsWith('.state') && diff.groups.some(g => g.value === 'absent' && g.engines.includes('litesvm'))
      && diff.groups.every(g => g.value === 'absent' || g.value?.lamports === '0'))
    return {known: true, label: 'LiteSVM removes accounts left with zero lamports; single-instruction runners keep them', ref: null};
  // An account that starts with zero lamports does not exist in Agave: it has no owner, no data and no
  // flags it can keep. The Lean model and leansol take it as written. Only the model and every Agave
  // engine on opposite sides count, so a split between the compiled engines is never hidden.
  const agave = runtimes.filter(e => e.startsWith('litesvm'));
  if (c?.accounts?.some(x => String(x.lamports) === '0' && (x.owner !== 'system' || x.data))
      && agave.length && diff.groups.some(g => g.engines.includes('lean-spec') && !agave.some(e => g.engines.includes(e)))
      && diff.groups.some(g => agave.every(e => g.engines.includes(e))))
    return {known: true, label: 'Agave treats an account with zero lamports as missing; the Lean model keeps its owner and data', ref: null};
  return {known: false, label: null, ref: null};
}

export const signature = d => `${d.field}: ${d.split}`;

function errorSummary(reports) {
  return Object.fromEntries(ENGINES.filter(e => reports[e]).map(e => [e, reports[e].outcome === 'success' ? 'success' : canonicalError(reports[e].error).name]));
}

/**
 * Run a campaign. `exec.engines(case)` returns {leansol, litesvm, jit-eager, jit-lazy} reports;
 * `exec.oracle(cases)` returns lean-spec reports in order. `onProgress` receives the live state.
 */
export async function runCampaign({program, cases: total = 200, seed = 1, batch = 40, concurrency = 4, shrink = true, source = ''}, exec, onProgress = () => {}) {
  const r = rng(seed), gen = generators[program], mask = volatileData[program] || {};
  if (!gen) throw Error('Unknown program ' + program);
  const state = {program, seed, total, done: 0, agreeing: 0, outcomes: {}, coverage: {}, harnessErrors: [], findings: [], startedAt: new Date().toISOString(), phase: 'fuzzing'};
  const bySig = new Map();

  async function evaluate(list) {
    const native = new Array(list.length);
    let next = 0;
    await Promise.all(Array.from({length: Math.min(concurrency, list.length)}, async () => {
      while (next < list.length) {
        const i = next++;
        try { native[i] = await exec.engines(list[i]); }
        catch (e) { native[i] = null; state.harnessErrors.push({case: list[i], error: e.message.slice(0, 500)}); }
      }
    }));
    const spec = await exec.oracle(list);
    return list.map((c, i) => native[i] && {case: c, reports: {'lean-spec': spec[i], ...native[i]}}).filter(Boolean);
  }

  while (state.done < total) {
    const list = Array.from({length: Math.min(batch, total - state.done)}, () => gen(r, {source}));
    for (const {case: c, reports} of await evaluate(list)) {
      state.done++;
      for (const e of ENGINES) if (reports[e]) state.coverage[e] = (state.coverage[e] || 0) + 1;
      const key = reports.litesvm ? (reports.litesvm.outcome === 'success' ? 'success' : canonicalError(reports.litesvm.error).name) : 'unavailable';
      state.outcomes[key] = (state.outcomes[key] || 0) + 1;
      const diffs = compareCase(reports, mask);
      const known = diffs.filter(d => classify(d, reports, c).known), fresh = diffs.filter(d => !classify(d, reports, c).known);
      if (!fresh.length) state.agreeing++;
      // Known differences: one finding per signature. New ones: one finding per combination of
      // signatures in a case, so one root cause that splits several fields reads as one finding.
      const groups = known.map(d => [signature(d), [d], classify(d, reports, c)]);
      if (fresh.length) groups.push(['new: ' + fresh.map(signature).sort().join(' ; '), fresh, {known: false, label: null, ref: null}]);
      for (const [sig, ds, info] of groups) {
        let f = bySig.get(sig);
        if (!f) {
          f = {signature: sig, diffs: ds.map(d => ({field: d.field, split: d.split})), ...info, count: 0, example: c, original: c, outcomes: errorSummary(reports), reports, minimized: false};
          bySig.set(sig, f); state.findings.push(f);
        }
        f.count++;
      }
    }
    onProgress(state);
  }

  if (shrink) {
    state.phase = 'shrinking';
    for (const f of state.findings.filter(f => !f.known)) {
      onProgress(state);
      for (let round = 0; round < 15; round++) {
        const candidates = simplifications(f.example).filter(c => complexity(c) < complexity(f.example));
        if (!candidates.length) break;
        const results = await evaluate(candidates);
        const freshSig = (rs, cc) => 'new: ' + compareCase(rs, mask).filter(d => !classify(d, rs, cc).known).map(signature).sort().join(' ; ');
        const keep = results.filter(x => freshSig(x.reports, x.case) === f.signature).sort((a, b) => complexity(a.case) - complexity(b.case))[0];
        if (!keep) break;
        f.example = keep.case; f.reports = keep.reports; f.outcomes = errorSummary(keep.reports);
      }
      f.minimized = true;
    }
  }
  state.phase = 'done'; state.finishedAt = new Date().toISOString();
  onProgress(state);
  return state;
}
