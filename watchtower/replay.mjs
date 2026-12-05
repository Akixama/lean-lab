#!/usr/bin/env node
// Replays one imported instruction/account snapshot against the local runtime checkouts.
// Usage: node watchtower/replay.mjs fixture.json [--targets lean-svm-jit,lean-client,ar-lean-svm] [--output report.json] [--check]
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {prepareFixture} from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work');
const targetConfig = JSON.parse(await readFile(path.join(here, 'targets.json'), 'utf8'));

export function signatures(results) {
  return results.flatMap(r => (r.suites || []).flatMap(s => (s.divergences || []).map(d =>
    [r.target, s.name, d.engine, d.kinds, d.reference, d.target].join('|')))).sort();
}
export function regressions(expected, actual) {
  const known = new Set(expected);
  return actual.filter(s => !known.has(s));
}

export async function replay(raw, {targets = targetConfig.targets.map(t => t.id), output, log = console.log} = {}) {
  const digest = (await import('node:crypto')).createHash('sha256').update(JSON.stringify(raw)).digest('hex');
  const dir = path.join(work, 'replays', digest.slice(0, 20));
  await mkdir(dir, {recursive: true});
  const fixture = await prepareFixture(raw, dir);
  const exported = path.join(dir, 'reference');
  await mkdir(exported, {recursive: true});
  const chosen = targets.map(id => {
    const t = targetConfig.targets.find(t => t.id === id);
    if (!t) throw Error(`Unknown runtime ${id}`);
    return t;
  });
  const jit = targetConfig.targets.find(t => t.id === 'lean-svm-jit');
  const ordered = [jit, ...chosen.filter(t => t.id !== jit.id)];
  const results = [];
  for (const target of ordered) {
    const checkout = path.join(work, target.id);
    const rev = spawnSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], {encoding: 'utf8'});
    if (rev.status !== 0) throw Error(`${target.name} checkout missing. Run node watchtower/watch.mjs --target ${target.id} first.`);
    const sha = rev.stdout.trim(), out = path.join(dir, `${target.id}.json`);
    log(`Checking ${target.name} @ ${sha.slice(0, 7)}`);
    const {runConformance} = await import(`./adapters/${target.adapter}/index.mjs`);
    const prior = process.env.WATCHTOWER_REFERENCE_DIR;
    if (target.id !== jit.id) process.env.WATCHTOWER_REFERENCE_DIR = exported;
    try {
      const run = await runConformance({target, checkout, out, suites: ['replay'], scale: 1, programs: [],
        targetDir: process.env.WATCHTOWER_CARGO_TARGET || path.join(work, `target-${target.id}`),
        env: target.id === jit.id ? {WATCHTOWER_REPLAY: dir, WATCHTOWER_EXPORT: exported, WATCHTOWER_SLOT: String(raw.slot || 123456)} : {},
        log: line => { if (/replay|Finished|Compiling|building|error/.test(line)) log(String(line).trim().slice(0, 240)); }});
      if (run.code !== 0) throw Error(`${target.name} failed: ${String(run.output).slice(-1500)}`);
      const report = JSON.parse(await readFile(out, 'utf8'));
      results.push({target: target.id, sha, ...report});
    } finally {
      if (prior === undefined) delete process.env.WATCHTOWER_REFERENCE_DIR;
      else process.env.WATCHTOWER_REFERENCE_DIR = prior;
    }
  }
  const actual = signatures(results.filter(r => targets.includes(r.target)));
  const newDifferences = Array.isArray(raw.baseline) ? regressions(raw.baseline, actual) : [];
  const report = {schema: 'lean-lab/replay-result-1', fixture: {hash: fixture.hash, label: fixture.label, source: raw.source || null,
    signersReplaced: fixture.signersReplaced, accountSnapshot: 'imported', transaction: 're-signed by Lean Lab'},
    checkedAt: new Date().toISOString(), results: results.filter(r => targets.includes(r.target)), signatures: actual,
    baseline: Array.isArray(raw.baseline) ? {expected: raw.baseline, newDifferences, passed: newDifferences.length === 0} : null};
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), file = args.shift();
  if (!file) { console.error('Usage: node watchtower/replay.mjs fixture.json [--targets ids] [--output path] [--check]'); process.exit(2); }
  const option = name => { const i = args.indexOf(name); if (i < 0) return null; const value = args[i + 1]; args.splice(i, 2); return value; };
  const targetNames = option('--targets'), output = option('--output');
  const check = args.includes('--check');
  if (args.some(a => a !== '--check')) { console.error(`Unknown option ${args.find(a => a !== '--check')}`); process.exit(2); }
  try {
    const raw = JSON.parse(await readFile(path.resolve(file), 'utf8'));
    if (check && !Array.isArray(raw.baseline)) throw Error('This fixture has no baseline. Download a regression test after its first run.');
    const report = await replay(raw, {targets: targetNames?.split(',') || undefined, output: output && path.resolve(output)});
    for (const r of report.results) { const s = r.suites?.[0]; console.log(`${r.target}: ${s?.cases || 0} case; ${JSON.stringify(s?.identical || {})}; ${s?.divergences.length || 0} differences`); }
    if (check) { console.log(report.baseline.passed ? 'Regression check passed' : `Regression check failed: ${report.baseline.newDifferences.join(', ')}`); if (!report.baseline.passed) process.exitCode = 1; }
    else console.log('Saved result:', output || '(pass --output to save)');
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
