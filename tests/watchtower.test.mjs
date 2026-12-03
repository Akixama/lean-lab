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
