import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {summarize} from '../watchtower/lib/summary.mjs';

const record = {
  sha: 'a'.repeat(40), short: 'aaaaaaa', date: '2026-12-03T05:36:00Z', message: 'Round 46', author: 'x', status: 'ok', checkedAt: 'now',
  suites: [
    {name: 'sbpf', cases: 300, identical: {eager: 300, lazy: 300}, divergences: []},
    {name: 'ata', cases: 300, identical: {eager: 0, lazy: 2}, divergences: [
      {engine: 'eager', kinds: 'state+logs+compute', reference: 'ok', target: 'ok', count: 39, example: ''},
      {engine: 'eager', kinds: 'error+compute', reference: 'InvalidSeeds', target: 'Custom(2)', count: 36, example: ''},
      {engine: 'lazy', kinds: 'outcome+state', reference: 'ok', target: 'Custom(1)', count: 26, example: ''},
    ]},
  ],
};

test('summary totals cases, identical results and finding groups across suites', () => {
  const s = summarize(record);
  assert.equal(s.cases, 600);
  assert.deepEqual(s.identical, {eager: 300, lazy: 302});
  assert.equal(s.findings, 3);
  assert.equal(s.behavior, 2, 'outcome or state differences count as behavior');
  assert.deepEqual(s.suites.map(x => [x.name, x.findings]), [['sbpf', 0], ['ata', 3]]);
});

test('a build failure summarizes without suites', () => {
  const s = summarize({...record, status: 'build-failed', suites: undefined});
  assert.equal(s.status, 'build-failed');
  assert.equal(s.cases, 0);
  assert.equal(s.findings, 0);
});

test('every tracked target names an adapter that exists', async () => {
  const config = JSON.parse(await readFile(new URL('../watchtower/targets.json', import.meta.url), 'utf8'));
  assert.ok(config.reference?.name);
  for (const t of config.targets) {
    assert.match(t.id, /^[a-z0-9-]+$/);
    const adapter = await import(`../watchtower/adapters/${t.adapter}/index.mjs`);
    assert.equal(typeof adapter.runConformance, 'function');
  }
});

test('leansol tx output parses into Agave-shaped logs, outcome and accounts', async () => {
  const {parse} = await import('../watchtower/adapters/lean-client/index.mjs');
  const c = {accounts: [
    {name: 'payer', key: 'P', owner: '11111111111111111111111111111111', lamports: '100', data: ''},
    {name: 'state', key: 'S', owner: 'Prog', lamports: '7', data: '00'},
    {name: 'fresh', key: 'F', absent: true},
  ]};
  const out = [
    'result       InstructionError(0, Custom(3))',
    'units        211 of 200,000',
    'log          Error: Account not associated with this Mint',
    'log          data: AQI=',
    'log          consumption: 199789 units remaining',
    'account      P            100 →             90 lamports   (changed)',
    'account      S              7 →              0 lamports   (closed)',
    '             data ',
    'account      F              0 →          1,000 lamports   (created)',
    '             data abcd',
    '             owner Prog',
  ].join('\n');
  const r = parse(out, c);
  assert.equal(r.outcome, 'Custom(3)');
  assert.equal(r.computeUnits, 211);
  assert.deepEqual(r.logs, ['Program log: Error: Account not associated with this Mint', 'Program data: AQI=', 'Program consumption: 199789 units remaining']);
  assert.deepEqual(r.accounts, [
    {name: 'payer', state: {lamports: '90', owner: '11111111111111111111111111111111', data: ''}},
    {name: 'state', state: null},
    {name: 'fresh', state: {lamports: '1000', owner: 'Prog', data: 'abcd'}},
  ]);
});

test('the reference turns on exactly the mainnet features LiteSVM lacks', async () => {
  const {referenceFeatures, mainnetFeatures} = await import('../watchtower/lib/reference.mjs');
  const snapshot = await mainnetFeatures();
  assert.ok(snapshot, 'watchtower/reference/mainnet-features.json is committed');
  const saved = process.env.WATCHTOWER_FEATURES;
  delete process.env.WATCHTOWER_FEATURES;
  try {
    assert.equal(await referenceFeatures(), snapshot.missing.map(f => f.id).join(','));
    process.env.WATCHTOWER_FEATURES = '';
    assert.equal(await referenceFeatures(), '', 'the environment overrides the snapshot');
  } finally {
    if (saved === undefined) delete process.env.WATCHTOWER_FEATURES; else process.env.WATCHTOWER_FEATURES = saved;
  }
});

test("the Lean model's errors are spelled as Agave spells them", async () => {
  const {modelError} = await import('../watchtower/adapters/ar-lean-svm/index.mjs');
  assert.equal(modelError('Svm.TxnError.instructionError 0 (Svm.InstrError.custom 4)'), 'Custom(4)');
  assert.equal(modelError('Svm.TxnError.instructionError 1 Svm.InstrError.privilegeEscalation'), 'PrivilegeEscalation');
  assert.equal(modelError('Svm.TxnError.insufficientFundsForRent'), 'InsufficientFundsForRent');
  assert.equal(modelError('Svm.TxnError.blockhashNotFound'), 'BlockhashNotFound');
});

test("the Lean model's output parses into final account states", async () => {
  const {parse} = await import('../watchtower/adapters/ar-lean-svm/index.mjs');
  const sys = '0'.repeat(64);
  const c = {accounts: [{name: 'a', key: '11111111111111111111111111111112', owner: '11111111111111111111111111111111', lamports: '5', data: ''},
    {name: 'b', key: '11111111111111111111111111111113', absent: true}]};
  const a = '00'.repeat(31) + '01', b = '00'.repeat(31) + '02';
  const out = parse(`stage executed\nerror -\nunits 150\nacct ${a} 0 ${sys} -\nacct ${b} 7 ${sys} abcd\n`, c);
  assert.equal(out.outcome, 'ok');
  assert.equal(out.computeUnits, 150);
  assert.deepEqual(out.accounts, [{name: 'a', state: null}, {name: 'b', state: {lamports: '7', owner: '11111111111111111111111111111111', data: 'abcd'}}]);
  assert.equal(parse('stage executed\nerror Svm.TxnError.instructionError 0 (Svm.InstrError.custom 1)\nunits 9\n', c).outcome, 'Custom(1)');
});
