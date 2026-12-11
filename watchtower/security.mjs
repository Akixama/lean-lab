#!/usr/bin/env node
// Watchtower security lens: read the latest stored result for each tracked runtime and rank its
// divergences by what they would mean on a chain that ran that runtime instead of Agave.
//
//   node watchtower/security.mjs            report on every target's latest commit
//   node watchtower/security.mjs --json     the same as JSON (written to watchtower/reference/security.json)
//
// Watchtower's headline is a conformance score. This is the complement: of the places a runtime does NOT
// match Agave, which ones a crafted transaction could abuse, and which are harmless. A divergence where
// the runtime commits a transaction mainnet rejects, or where two runtimes commit different state, is a
// security problem; a different error spelling or a compute-unit delta is not.
import {readFile, writeFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {classify, isCritical} from './lib/compare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.join(here, 'results');
const readJson = async p => JSON.parse(await readFile(p, 'utf8'));

const SEVERITY = ['critical', 'denial-of-service', 'liveness', 'tooling', 'cosmetic'];

/** The security findings of one stored commit record: one entry per divergence group, worst first. */
export function securityFindings(record) {
  const out = [];
  for (const s of record.suites || []) {
    for (const d of s.divergences || []) {
      const c = classify(d.reference, d.target, d.kinds);
      out.push({suite: s.name, engine: d.engine, count: d.count, kinds: d.kinds,
        reference: d.reference, target: d.target, ...c, severityName: SEVERITY[c.severity],
        example: (d.example || '').split('\n')[0]});
    }
  }
  return out.sort((a, b) => a.severity - b.severity || b.count - a.count);
}

export function securitySummary(findings) {
  const cases = n => findings.filter(n).reduce((s, f) => s + f.count, 0);
  return {
    critical: cases(f => isCritical(f.class)),
    commitsRejected: cases(f => f.class === 'commits-rejected'),
    stateDivergence: cases(f => f.class === 'state-divergence'),
    crash: cases(f => f.class === 'crash'),
    liveness: cases(f => f.class === 'rejects-accepted'),
    benign: cases(f => f.severity >= 3),
    groups: findings.length,
  };
}

async function latestPerTarget() {
  const index = await readJson(path.join(resultsDir, 'index.json'));
  const out = [];
  for (const t of index.targets) {
    const sha = t.commits[0]?.sha;
    if (!sha) continue;
    try { out.push({target: t, record: await readJson(path.join(resultsDir, t.id, `${sha}.json`))}); } catch {}
  }
  return out;
}

async function main() {
  const asJson = process.argv.includes('--json');
  const targets = await latestPerTarget();
  const report = [];
  for (const {target, record} of targets) {
    const findings = securityFindings(record);
    report.push({target: target.id, name: target.name, commit: record.short, summary: securitySummary(findings),
      findings: findings.filter(f => f.severity <= 2)});
  }
  if (asJson) {
    await writeFile(path.join(here, 'reference', 'security.json'), JSON.stringify({checkedAt: new Date().toISOString(), report}, null, 1) + '\n');
    console.log('wrote watchtower/reference/security.json');
    return;
  }
  for (const r of report) {
    const s = r.summary;
    console.log(`\n${r.name} (${r.commit})`);
    console.log(`  critical ${s.critical} cases  (commits-rejected ${s.commitsRejected}, state-divergence ${s.stateDivergence})  ·  DoS ${s.crash}  ·  liveness ${s.liveness}  ·  benign ${s.benign}`);
    for (const f of r.findings) {
      console.log(`  [${f.severityName}] ${f.suite} ${f.engine} ×${f.count}: ${f.reference} → ${f.target}`);
      console.log(`      ${f.title}`);
      console.log(`      ${f.example.slice(0, 96)}`);
    }
  }
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
