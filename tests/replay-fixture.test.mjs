import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {validateFixture, prepareFixture} from '../watchtower/fixture.mjs';
import {signatures, regressions} from '../watchtower/replay.mjs';

const sample = JSON.parse(await readFile(new URL('../watchtower/fixtures/system-transfer.json', import.meta.url), 'utf8'));

test('transaction fixture preserves the instruction and swaps signers deterministically', async () => {
  assert.equal(validateFixture(sample).signers.length, 1);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lean-lab-replay-'));
  try {
    const first = await prepareFixture(sample, dir);
    const text = await readFile(path.join(dir, 'cases.txt'), 'utf8');
    assert.match(text, /^D System transfer · one lamport/m);
    assert.match(text, /^I 11111111111111111111111111111111 020000000100000000000000/m);
    assert.doesNotMatch(text, /M oDKGXbMxAnjd8gHzDHPNbCBuSBUtGBQi25NGN3ux1aL/);
    assert.match(text, /^S [0-9a-f]{64}$/m);
    assert.equal((await prepareFixture(sample, dir)).hash, first.hash);
    assert.equal(await readFile(path.join(dir, 'cases.txt'), 'utf8'), text);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('fixture rejects malformed snapshots and program binaries', () => {
  assert.throws(() => validateFixture({...sample, accounts: [{...sample.accounts[0], lamports: '-1'}]}), /UInt64/);
  assert.throws(() => validateFixture({...sample, programs: [{id: sample.instruction.programId, binary: 'AAAA'}]}), /sBPF ELF/);
});

test('regression gate detects a new runtime behavior group', () => {
  const prior = ['lean-client|replay|leansol|error|A|B'];
  const now = signatures([{target: 'lean-client', suites: [{name: 'replay', divergences: [
    {engine: 'leansol', kinds: 'error', reference: 'A', target: 'B'},
    {engine: 'leansol', kinds: 'state', reference: 'ok', target: 'ok'},
  ]}]}]);
  assert.deepEqual(regressions(prior, now), ['lean-client|replay|leansol|state|ok|ok']);
});
