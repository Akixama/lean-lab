// Adapter for Lean Client (github.com/MidTermDev/lean-Solana-client): a Solana validator client in
// Lean 4 whose bank applies whole signed transactions with `leansol tx`.
//
// 1. The reference corpus (signed transactions, accounts before, programs, and LiteSVM's results) is
//    exported once by the Rust runner and cached; it does not depend on the target.
// 2. `leansol` is built at the checked-out commit (Linux x86-64; through WSL on Windows).
// 3. Every case is replayed with `leansol tx` and compared with LiteSVM: outcome, error, compute
//    units, program logs and every account.
import {readFile, writeFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {groupKey, differences, normalizeError, programLogs} from '../../lib/compare.mjs';
import {referenceCorpus, inLinux, linux} from '../../lib/corpus.mjs';

const watchtower = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const quote = s => `'${String(s).replaceAll("'", "'\\''")}'`;

// Linux limits one argument to 128 KiB and all of them to about 2 MiB; `leansol tx` takes each account's
// data as an argument, so a case with a larger account cannot be given to it (it is counted as skipped).
const MAX_ARG = 120_000, MAX_ARGS = 1_500_000;

/** The shell command for one case, or null if its accounts are too large for `leansol tx`'s arguments. */
function commandFor(c, refDir) {
  // `leansol tx` builds its Clock from --slot alone (Unix time 0), so a case that depends on the time
  // (the escrow's Reclaim checks its deadline against it) cannot be given to it either.
  if (c.suite === 'escrow' && /: Reclaim,/.test(c.describe)) return null;
  const args = ['./build/leansol', 'tx', c.tx, '--full', '--slot', c.slot, '--programs', linux(path.join(watchtower, 'reference', 'programs')),
    '--account', `${c.payer}:system:${c.payerLamports}:`];
  for (const a of c.accounts) if (!a.absent) args.push('--account', `${a.key}:${a.owner}:${a.lamports}:${a.data}`);
  for (const p of c.programs) args.push('--program', `${p.id}=${linux(path.join(refDir, p.file))}`);
  if (args.some(a => String(a).length > MAX_ARG) || args.reduce((n, a) => n + String(a).length + 1, 0) > MAX_ARGS) return null;
  return args.map(quote).join(' ');
}

/** Parse `leansol tx` output into the reference's shape. */
export function parse(text, c) {
  const result = text.match(/^result\s+(.*)$/m)?.[1]?.trim() ?? `no result: ${text.trim().split('\n').pop()}`;
  const units = text.match(/^units\s+([\d,]+) of/m)?.[1];
  // leansol prints each program log bare ("data: ..." for sol_log_data, "consumption: ..." for
  // sol_log_compute_units); Agave prefixes them. Put the prefixes back.
  const logs = [...text.matchAll(/^log\s{10}(.*)$/gm)].map(m => m[1])
    .map(l => /^(data|consumption): /.test(l) ? `Program ${l}` : `Program log: ${l}`);
  const changes = new Map();
  let current = null;
  for (const line of text.split('\n')) {
    const a = line.match(/^account\s+(\S+)\s+[\d,]+\s+→\s+([\d,]+) lamports/);
    if (a) { current = {lamports: a[2].replaceAll(',', '')}; changes.set(a[1], current); continue; }
    const d = line.match(/^\s{13}data ?([0-9a-f]*)$/);
    if (d && current) { current.data = d[1]; continue; }
    const o = line.match(/^\s{13}owner (\S+)$/);
    if (o && current) { current.owner = o[1]; continue; }
    if (!/^\s{13}/.test(line)) current = null;
  }
  const accounts = c.accounts.map(a => {
    const before = a.absent ? null : {lamports: a.lamports, owner: a.owner, data: a.data};
    const ch = changes.get(a.key);
    if (!ch) return {name: a.name, state: before};
    if (ch.lamports === '0') return {name: a.name, state: null};
    return {name: a.name, state: {lamports: ch.lamports, owner: ch.owner ?? before?.owner ?? '11111111111111111111111111111111', data: ch.data ?? before?.data ?? ''}};
  });
  const outcome = result === 'success' ? 'ok' : normalizeError(result);
  return {outcome, raw: result === 'success' ? '' : result, computeUnits: units ? Number(units.replaceAll(',', '')) : 0, logs: programLogs(logs), accounts};
}

export async function runConformance({target, checkout, out, scale = 1, suites, programs = [], log = () => {}}) {
  const started = Date.now();
  const refDir = await referenceCorpus({scale, suites, programs, log});
  log('  building leansol');
  const build = await inLinux(target, checkout, 'make', ['build/leansol'], {timeout: 60 * 60 * 1000});
  if (build.code !== 0) return {code: build.code, output: build.output};
  log('  Finished building leansol');

  const cases = (await readFile(path.join(refDir, 'cases.jsonl'), 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  const outputs = new Map();
  const batchFile = path.join(checkout, '.watchtower-batch.sh');
  for (let i = 0; i < cases.length; i += 250) {
    const lines = ['#!/bin/sh'];
    cases.slice(i, i + 250).forEach((c, j) => { const cmd = commandFor(c, refDir); if (cmd) lines.push(`echo "@@case ${i + j}"`, `${cmd} 2>&1`, 'echo "@@end"'); else outputs.set(i + j, null); });
    await writeFile(batchFile, lines.join('\n') + '\n');
    const r = await inLinux(target, checkout, 'sh', ['.watchtower-batch.sh'], {timeout: 60 * 60 * 1000});
    // Full stdout (the combined `output` is capped); each case's output sits between its markers.
    for (const m of r.stdout.replaceAll('\r\n', '\n').matchAll(/@@case (\d+)\n([\s\S]*?)@@end/g)) outputs.set(Number(m[1]), m[2]);
    log(`  replayed ${Math.min(i + 250, cases.length)} of ${cases.length} cases`);
  }
  await rm(batchFile, {force: true});

  const meta = JSON.parse(await readFile(path.join(refDir, 'suites.json'), 'utf8'));
  const bySuite = new Map(meta.map(s => [s.name, {name: s.name, about: s.about, cases: 0, skipped: 0, identical: {leansol: 0}, groups: new Map()}]));
  cases.forEach((c, i) => {
    const s = bySuite.get(c.suite);
    if (outputs.get(i) === null) { s.skipped++; return; }
    s.cases++;
    const target = parse(outputs.get(i) ?? 'no output', c);
    // `leansol tx` does not print return data, so Agave's "Program return:" lines are left out here.
    const reference = {...c.reference, logs: c.reference.logs.filter(l => !l.startsWith('Program return:'))};
    const diff = differences(reference, target);
    if (!diff.length) { s.identical.leansol++; return; }
    const key = groupKey('leansol', diff, c.reference.outcome, target.outcome);
    if (!s.groups.has(key)) {
      s.groups.set(key, {engine: 'leansol', kinds: diff.join('+'), reference: c.reference.outcome, target: target.outcome, count: 0,
        example: `${c.describe}\ntransaction: ${c.tx}\nreference: ${c.reference.outcome} ${c.reference.raw} | compute ${c.reference.computeUnits} | logs ${JSON.stringify(c.reference.logs)}\n` +
          `target:    ${target.outcome} ${target.raw} | compute ${target.computeUnits} | logs ${JSON.stringify(target.logs)}\n` +
          (diff.includes('state') ? `state: ${JSON.stringify(c.reference.accounts.filter((a, k) => JSON.stringify(a) !== JSON.stringify(target.accounts[k])).slice(0, 1))} vs ${JSON.stringify(target.accounts.filter((a, k) => JSON.stringify(a) !== JSON.stringify(c.reference.accounts[k])).slice(0, 1))}\n` : '')});
    }
    s.groups.get(key).count++;
  });
  const report = {
    reference: 'litesvm 0.18.2 (Agave)', engines: ['leansol'], durationMs: Date.now() - started,
    suites: [...bySuite.values()].map(({groups, ...s}) => ({...s, divergences: [...groups.values()]})),
  };
  await writeFile(out, JSON.stringify(report));
  for (const s of report.suites) log(`${s.name.padEnd(11)} ${String(s.cases).padStart(5)} cases  identical leansol ${String(s.identical.leansol).padStart(5)}${s.skipped ? `  (${s.skipped} skipped: inputs leansol tx cannot take)` : ''}`);
  return {code: 0, output: ''};
}
