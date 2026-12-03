// Compact per-commit summary for the index and the dashboard.
export function summarize(record) {
  const suites = record.suites || [];
  const cases = suites.reduce((n, s) => n + s.cases, 0);
  const identical = {
    eager: suites.reduce((n, s) => n + s.identical.eager, 0),
    lazy: suites.reduce((n, s) => n + s.identical.lazy, 0),
  };
  // A finding group is one (suite, engine, kinds, reference outcome, target outcome) combination.
  const findings = suites.reduce((n, s) => n + s.divergences.length, 0);
  const behavior = suites.reduce((n, s) => n + s.divergences.filter(d => /outcome|state/.test(d.kinds)).length, 0);
  return {
    sha: record.sha, short: record.short, date: record.date, message: record.message, author: record.author,
    status: record.status, checkedAt: record.checkedAt, cases, identical, findings, behavior,
    suites: suites.map(s => ({name: s.name, cases: s.cases, identical: s.identical, findings: s.divergences.length})),
  };
}
