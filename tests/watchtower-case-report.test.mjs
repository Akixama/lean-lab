import test from 'node:test';
import assert from 'node:assert/strict';
import {caseReport} from '../public/watchtower-view.mjs';

test('case report ties the recorded divergence to a reproducible commit', () => {
  const result = {
    target: 'lean-svm-jit',
    sha: '94c5a231d22fd02c8d0fdf0f7abc6793b65cfaaf',
    checkedAt: '2026-12-03T23:46:55Z',
  };
  const finding = {
    engine: 'lazy', kinds: 'outcome+state+logs+compute', count: 3,
    reference: 'ok', target: 'RuntimeCrashed',
    example: 'Phoenix: Eternal instruction 0\nreference: ok\ntarget: RuntimeCrashed',
  };
  const report = caseReport(result, 'mainnet', finding);
  assert.match(report, /Engine: lazy/);
  assert.match(report, /Phoenix: Eternal instruction 0/);
  assert.match(report, /node watchtower\/watch\.mjs --target lean-svm-jit --commit 94c5a231d22fd02c8d0fdf0f7abc6793b65cfaaf/);
  assert.match(report, /not a historical transaction replay/);
});
