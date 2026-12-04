// Adapter for Asymmetric Research's executable Lean model of the Solana runtime
// (github.com/asymmetric-research/lean-svm), the model lean-svm's compiler proofs are stated against.
//
// The same exported corpus as Lean Client: every case's signed wire transaction is authenticated and parsed
// by the model itself (`Svm.Wire.verify`) and executed by `Svm.executeTxn`, through a small driver
// (WatchtowerDriver.lean) built into the checked-out commit for this run only. The model does not record
// program logs, so they are not compared; everything else is: outcome, error, compute units and every
// account.
import {readFile, writeFile, copyFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {groupKey, differences, normalizeError} from '../../lib/compare.mjs';
import {referenceCorpus, inLinux, linux} from '../../lib/corpus.mjs';
import {mainnetFeatures} from '../../lib/reference.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const watchtower = path.resolve(here, '..', '..');
const DRIVER = path.join(here, 'WatchtowerDriver.lean');

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58hex(s) {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  let hex = n.toString(16);
  if (hex === '0') hex = '';
  hex = hex.padStart(hex.length + (hex.length % 2), '0');
  let zeros = 0;
  for (const c of s) { if (c !== '1') break; zeros++; }
  return ('00'.repeat(zeros) + hex).padStart(64, '0');
}
const hexb58 = hex => {
  let n = BigInt('0x' + (hex || '0')), s = '';
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (let i = 0; i < hex.length && hex.slice(i, i + 2) === '00'; i += 2) s = '1' + s;
  return s;
};

/** The model's error, `repr` of a TxnError, spelled as Agave spells it. */
export function modelError(repr) {
  const s = repr.replace(/Svm\.(TxnError|InstrError)\./g, '').trim();
  const pascal = w => w[0].toUpperCase() + w.slice(1);
  const ix = s.match(/^instructionError\s+(\d+)\s+\((.*)\)$/) || s.match(/^instructionError\s+(\d+)\s+(\w+)$/);
  if (ix) {
    const inner = ix[2].trim();
    const custom = inner.match(/^custom\s+(\d+)$/);
    return custom ? `Custom(${custom[1]})` : pascal(inner);
  }
  return pascal(s.split(/\s/)[0]);
}

export function parse(text, c) {
  const field = name => text.match(new RegExp(`^${name} (.*)$`, 'm'))?.[1]?.trim();
  const stage = field('stage') ?? 'no output';
  const error = field('error');
  const after = new Map();
  for (const m of text.matchAll(/^acct (\S+) (\d+) (\S+) (\S+)$/gm)) after.set(hexb58(m[1]), {lamports: m[2], owner: hexb58(m[3]), data: m[4] === '-' ? '' : m[4]});
  const accounts = c.accounts.map(a => {
    const now = after.get(a.key);
    if (!now) return {name: a.name, state: a.absent ? null : {lamports: a.lamports, owner: a.owner, data: a.data}};
    return {name: a.name, state: now.lamports === '0' ? null : now};
  });
  let outcome;
  if (!error) outcome = `NoResult(${text.trim().split('\n').pop()?.slice(0, 80) ?? ''})`;
  else if (error === '-') outcome = 'ok';
  else if (error.startsWith('gap:')) outcome = 'ModelGap';
  else if (error.startsWith('wire:')) outcome = 'WireRejected';
  else outcome = normalizeError(modelError(error));
  return {outcome, raw: error === '-' ? '' : `${stage}: ${error}`, computeUnits: Number(field('units') ?? 0), logs: [], accounts};
}

export async function runConformance({target, checkout, out, scale = 1, suites, programs = [], log = () => {}}) {
  const started = Date.now();
  const refDir = await referenceCorpus({scale, suites, programs, log});
  const lakefile = path.join(checkout, 'lakefile.toml');
  const original = await readFile(lakefile, 'utf8');
  const driverFile = path.join(checkout, 'WatchtowerDriver.lean');
  const inputFile = path.join(checkout, '.watchtower-input.txt');
  const outputs = new Map();
  try {
    await copyFile(DRIVER, driverFile);
    await writeFile(lakefile, original.trimEnd() + '\n\n[[lean_exe]]\nname = "watchtower-driver"\nroot = "WatchtowerDriver"\n');
    log('  building the model and the Watchtower driver');
    const build = await inLinux(target, checkout, target.lake || 'lake', ['build', 'watchtower-driver'], {timeout: 3 * 60 * 60 * 1000});
    if (build.code !== 0) return {code: build.code, output: build.output};
    log('  Finished building the model');

    // the input: features, sysvars, then each case's transaction, accounts and programs
    const features = (await mainnetFeatures())?.activeIds || [];
    const prefix = id => Buffer.from(b58hex(id), 'hex').readBigUInt64LE(0).toString();
    const lines = ['F ' + features.map(prefix).join(' ')];
    for (const l of (await readFile(path.join(refDir, 'sysvars.txt'), 'utf8')).split('\n').filter(Boolean)) {
      const [id, owner, lamports, data] = l.split(' ');
      lines.push(`Y ${b58hex(id)} ${b58hex(owner)} ${lamports} ${data}`);
    }
    const cases = (await readFile(path.join(refDir, 'cases.jsonl'), 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
    const builtin = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL']
      .map(id => `P ${b58hex(id)} ${linux(path.join(watchtower, 'reference', 'programs', id + '.so'))}`);
    // A bank always holds the System program: an executable account of the native loader.
    builtin.push(`A ${b58hex('11111111111111111111111111111111')} ${b58hex('NativeLoader1111111111111111111111111111111')} 1 1 ${Buffer.from('system_program').toString('hex')}`);
    cases.forEach((c, i) => {
      lines.push(`C ${i}`, `T ${Buffer.from(c.tx, 'base64').toString('hex')}`, `A ${b58hex(c.payer)} ${'0'.repeat(64)} ${c.payerLamports} 0 -`);
      for (const a of c.accounts) if (!a.absent) lines.push(`A ${b58hex(a.key)} ${b58hex(a.owner)} ${a.lamports} 0 ${a.data || '-'}`);
      lines.push(...builtin);
      for (const p of c.programs) lines.push(`P ${b58hex(p.id)} ${linux(path.join(refDir, p.file))}`);
      lines.push('E');
    });
    await writeFile(inputFile, lines.join('\n') + '\n');
    log(`  running ${cases.length} cases in the model`);
    const r = await inLinux(target, checkout, 'sh', ['-c', './.lake/build/bin/watchtower-driver < .watchtower-input.txt'], {timeout: 6 * 60 * 60 * 1000});
    for (const m of r.stdout.replaceAll('\r\n', '\n').matchAll(/@@case (\d+)\n([\s\S]*?)@@end/g)) outputs.set(Number(m[1]), m[2]);
    if (!outputs.size) return {code: 1, output: r.output};

    const meta = JSON.parse(await readFile(path.join(refDir, 'suites.json'), 'utf8'));
    const bySuite = new Map(meta.map(s => [s.name, {name: s.name, about: s.about, cases: 0, skipped: 0, identical: {model: 0}, groups: new Map()}]));
    cases.forEach((c, i) => {
      const s = bySuite.get(c.suite);
      const t = parse(outputs.get(i) ?? 'no output', c);
      // The model refuses a transaction larger than a network packet (1,232 bytes), as the network does;
      // the harness's signers can make a replayed mainnet transaction that large, so it is skipped.
      if (t.outcome === 'WireRejected' && /malformedPacket/.test(t.raw) && Buffer.from(c.tx, 'base64').length > 1232) { s.skipped++; return; }
      s.cases++;
      // The model records no program logs, and reports InsufficientFundsForRent without the account index.
      const reference = {...c.reference, logs: [], outcome: c.reference.outcome.replace(/ \{ account_index: \d+ \}$/, '')};
      const diff = differences(reference, t);
      if (!diff.length) { s.identical.model++; return; }
      const key = groupKey('model', diff, reference.outcome, t.outcome);
      if (!s.groups.has(key)) {
        s.groups.set(key, {engine: 'model', kinds: diff.join('+'), reference: reference.outcome, target: t.outcome, count: 0,
          example: `${c.describe}\ntransaction: ${c.tx}\nreference: ${c.reference.outcome} ${c.reference.raw} | compute ${c.reference.computeUnits}\n` +
            `target:    ${t.outcome} ${t.raw} | compute ${t.computeUnits}\n` +
            (diff.includes('state') ? `state: ${JSON.stringify(c.reference.accounts.filter((a, k) => JSON.stringify(a) !== JSON.stringify(t.accounts[k])).slice(0, 1))} vs ${JSON.stringify(t.accounts.filter((a, k) => JSON.stringify(a) !== JSON.stringify(c.reference.accounts[k])).slice(0, 1))}\n` : '')});
      }
      s.groups.get(key).count++;
    });
    const report = {reference: 'litesvm 0.18.2 (Agave)', engines: ['model'], durationMs: Date.now() - started,
      suites: [...bySuite.values()].map(({groups, ...s}) => ({...s, divergences: [...groups.values()]}))};
    await writeFile(out, JSON.stringify(report));
    for (const s of report.suites) log(`${s.name.padEnd(11)} ${String(s.cases).padStart(5)} cases  identical model ${String(s.identical.model).padStart(5)}${s.skipped ? `  (${s.skipped} skipped: larger than a network packet)` : ''}`);
    return {code: 0, output: ''};
  } finally {
    await writeFile(lakefile, original);
    await rm(driverFile, {force: true});
    await rm(inputFile, {force: true});
  }
}
