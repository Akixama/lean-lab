import test from 'node:test';
import assert from 'node:assert/strict';
import {serializeInput, keyBytes, base58, segments} from '../fuzz/abi.mjs';
import {decodeReturnCode, parseOracle, casesText} from '../fuzz/lean-oracle.mjs';
import {canonicalError, compareCase, classify} from '../fuzz/campaign.mjs';
import {generators, rng, simplifications, complexity} from '../fuzz/generate.mjs';

const acct = (name, extra = {}) => ({name, owner: 'program', lamports: '1000000', data: 'e703000000000000', signer: false, writable: true, ...extra});

test('input buffer follows the aligned Solana ABI layout', () => {
  const {buffer, headers} = serializeInput([acct('counter')], '01');
  assert.equal(buffer.readBigUInt64LE(0), 1n);
  assert.deepEqual(headers, [{name: 'counter', offset: 8}]);
  assert.equal(buffer[8], 0xff);
  assert.equal(buffer[10], 1, 'writable');
  assert.deepEqual(buffer.subarray(16, 48), keyBytes('counter'));
  assert.deepEqual(buffer.subarray(48, 80), keyBytes('program'));
  assert.equal(buffer.readBigUInt64LE(8 + 72), 1000000n);
  assert.equal(buffer.readBigUInt64LE(8 + 80), 8n);
  const ixLen = 8 + 88 + 8 + 10240 + 8;
  assert.equal(buffer.readBigUInt64LE(ixLen), 1n);
  assert.equal(buffer[ixLen + 8], 1);
  assert.deepEqual(buffer.subarray(ixLen + 9), keyBytes('program'));
});

test('duplicate metas become markers and share merged flags', () => {
  const {buffer, headers} = serializeInput([acct('counter', {signer: false}), acct('counter', {signer: true, writable: false})], '03');
  assert.equal(headers.length, 1);
  assert.equal(buffer[9], 1, 'signer flag merged into the first entry');
  const dup = 8 + 88 + 8 + 10240 + 8;
  assert.equal(buffer[dup], 0, 'duplicate marker points at index 0');
});

test('builtin return codes decode like Agave', () => {
  assert.equal(decodeReturnCode('0'), null);
  assert.equal(decodeReturnCode('7'), 'Custom(7)');
  assert.equal(decodeReturnCode(String(1n << 32n)), 'Custom(0)');
  assert.equal(decodeReturnCode(String(24n << 32n)), 'ArithmeticOverflow');
  assert.equal(decodeReturnCode(String((24n << 32n) | 1n)), 'InvalidError');
  assert.equal(decodeReturnCode(String(99n << 32n)), 'InvalidError');
});

test('errors from every engine share one vocabulary', () => {
  assert.equal(canonicalError('InstructionError(0, IllegalOwner)').name, 'IllegalOwner');
  assert.equal(canonicalError('Builtin(IllegalOwner)').name, 'IllegalOwner');
  assert.equal(canonicalError('illegalOwner').name, 'IllegalOwner');
  const raw = canonicalError('Custom(77309411328)');
  assert.equal(raw.raw, true);
  assert.equal(raw.decoded, 'IllegalOwner');
  assert.notEqual(raw.name, 'IllegalOwner', 'an undecoded builtin stays visible');
});

const report = (outcome, error, accounts = [{name: 'counter', exists: true, lamports: '1', data: '00', owner: 'x'}]) => ({outcome, error, logs: [], accounts, computeUnits: 10});

test('raw JIT builtin errors are a known difference, not a new finding', () => {
  const rs = {'lean-spec': report('rejected', 'IllegalOwner'), leansol: report('rejected', 'IllegalOwner'), litesvm: report('rejected', 'InstructionError(0, IllegalOwner)'),
    'jit-eager': report('rejected', 'Custom(77309411328)'), 'jit-lazy': report('rejected', 'Custom(77309411328)')};
  const diffs = compareCase(rs);
  assert.deepEqual(diffs.map(d => d.field), ['error']);
  assert.equal(classify(diffs[0], rs).known, true);
});

test('a raw JIT code that decodes to a different error is new', () => {
  const rs = {'lean-spec': report('rejected', 'IllegalOwner'), leansol: report('rejected', 'IllegalOwner'), litesvm: report('rejected', 'InstructionError(0, IllegalOwner)'),
    'jit-eager': report('rejected', 'Custom(25769803776)'), 'jit-lazy': report('rejected', 'Custom(25769803776)')};
  assert.equal(classify(compareCase(rs)[0], rs).known, false);
});

test('Lean spec state is not compared on rejected runs', () => {
  const partial = report('rejected', 'InsufficientFunds', [{name: 'counter', exists: true, lamports: '0', data: '00', owner: 'x'}]);
  const rs = {'lean-spec': partial, leansol: report('rejected', 'InsufficientFunds'), litesvm: report('rejected', 'InsufficientFunds'),
    'jit-eager': report('rejected', 'InsufficientFunds'), 'jit-lazy': report('rejected', 'InsufficientFunds')};
  assert.deepEqual(compareCase(rs), []);
});

test('oracle output parses into runner-shaped reports', () => {
  const c = {id: '0', ...{instruction: '01', accounts: [acct('counter')]}};
  assert.match(casesText([c]), /^case 0 \d+\nseg /);
  const out = `case 0 code 0\nacc 8 1000000 ${keyBytes('program').toString('hex')} e803000000000000\nlog hi\nend\n`;
  const [r] = parseOracle(out, [c]);
  assert.equal(r.outcome, 'success');
  assert.deepEqual(r.logs, ['hi']);
  assert.deepEqual(r.accounts[0], {name: 'counter', exists: true, lamports: '1000000', data: 'e803000000000000', owner: base58(keyBytes('program'))});
});

test('generators are deterministic and shrinking only simplifies', () => {
  for (const program of ['Counter', 'Vault']) {
    const a = rng(42), b = rng(42);
    const xs = Array.from({length: 50}, () => generators[program](a)), ys = Array.from({length: 50}, () => generators[program](b));
    assert.deepEqual(xs, ys);
    for (const c of xs) for (const s of simplifications(c)) assert.ok(complexity(s) <= complexity(c));
  }
});

test('segments cover every non-zero byte', () => {
  const {buffer} = serializeInput([acct('counter')], '02ff');
  const rebuilt = Buffer.alloc(buffer.length);
  for (const [o, h] of segments(buffer)) Buffer.from(h, 'hex').copy(rebuilt, o);
  assert.deepEqual(rebuilt, buffer);
});

test('a new difference is never merged into a known finding with the same engine split', async () => {
  const {runCampaign} = await import('../fuzz/campaign.mjs');
  const rep = (outcome, error) => ({outcome, error, logs: [], accounts: [], computeUnits: 1});
  let call = 0;
  // Case 1: every engine fails inside a CPI (known). Case 2: same split, but LiteSVM aborts differently (new).
  const runs = [
    {leansol: rep('rejected', 'call to a program that is not loaded: X'), litesvm: rep('rejected', 'UnsupportedProgramId'), 'jit-eager': rep('rejected', 'Custom(18)'), 'jit-lazy': rep('rejected', 'Custom(18)')},
    {leansol: rep('rejected', 'call to a program that is not loaded: X'), litesvm: rep('rejected', 'ProgramFailedToComplete'), 'jit-eager': rep('rejected', 'Custom(18)'), 'jit-lazy': rep('rejected', 'Custom(18)')},
  ];
  const exec = {engines: async () => runs[call++ % 2], oracle: async cs => cs.map(() => rep('rejected', 'Custom(1)'))};
  const s = await runCampaign({program: 'Counter', cases: 2, batch: 1, concurrency: 1, shrink: false}, exec);
  assert.equal(s.findings.filter(f => f.known).length, 1);
  assert.equal(s.findings.filter(f => !f.known).length, 1);
  assert.equal(s.agreeing, 1);
});
