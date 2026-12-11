// Compact per-commit summary for the index and the dashboard. Engines are per target
// (lean-svm-jit: eager and lazy; Lean Client: leansol).
import {classify, isCritical} from './compare.mjs';

export function summarize(record) {
  const suites = record.suites || [];
  const cases = suites.reduce((n, s) => n + s.cases, 0);
  const identical = {};
  for (const s of suites) for (const [engine, n] of Object.entries(s.identical)) identical[engine] = (identical[engine] || 0) + n;
  // A finding group is one (suite, engine, kinds, reference outcome, target outcome) combination.
  const findings = suites.reduce((n, s) => n + s.divergences.length, 0);
  const behavior = suites.reduce((n, s) => n + s.divergences.filter(d => /outcome|state/.test(d.kinds)).length, 0);
  // Security lens: cases where this runtime commits a transaction Agave rejects, or two runtimes commit
  // different state — the divergences a crafted transaction could abuse or that would split a chain.
  const critical = suites.reduce((n, s) => n + s.divergences.filter(d => isCritical(classify(d.reference, d.target, d.kinds).class)).reduce((m, d) => m + d.count, 0), 0);
  return {
    sha: record.sha, short: record.short, date: record.date, message: record.message, author: record.author,
    status: record.status, checkedAt: record.checkedAt, cases, identical, findings, behavior, critical,
    suites: suites.map(s => ({name: s.name, cases: s.cases, ...(s.skipped ? {skipped: s.skipped} : {}), identical: s.identical, findings: s.divergences.length})),
  };
}

/** The lowest identical count across a commit's engines. */
export const worstIdentical = identical => Math.min(...Object.values(identical || {}).concat(Object.keys(identical || {}).length ? [] : [0]));
