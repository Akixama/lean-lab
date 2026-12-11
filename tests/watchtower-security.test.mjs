import test from 'node:test';
import assert from 'node:assert/strict';
import {classify, isCritical} from '../watchtower/lib/compare.mjs';
import {securityFindings, securitySummary} from '../watchtower/security.mjs';

test('classify names the security impact of a divergence', () => {
  // the runtime commits a transaction Agave rejects — the exploitable class
  assert.equal(classify('InvalidRealloc', 'ok', 'outcome+state+compute').class, 'commits-rejected');
  assert.equal(classify('InsufficientFundsForRent { account_index: 1 }', 'ok', 'outcome+state').class, 'commits-rejected');
  assert.ok(isCritical(classify('InvalidRealloc', 'ok', 'outcome').class));
  // both succeed but commit different state — a consensus split
  assert.equal(classify('ok', 'ok', 'state+logs+compute').class, 'state-divergence');
  assert.ok(isCritical(classify('ok', 'ok', 'state').class));
  // the runtime aborts where Agave runs — a DoS lever
  assert.equal(classify('ok', 'RuntimeCrashed', 'outcome+state').class, 'crash');
  // valid transaction rejected — liveness, not an attacker win
  assert.equal(classify('ok', 'Custom(1)', 'outcome+logs').class, 'rejects-accepted');
  assert.ok(!isCritical(classify('ok', 'Custom(1)', 'outcome').class));
  // both reject, different code — tooling only
  assert.equal(classify('Custom(0)', 'Custom(1)', 'error').class, 'wrong-error');
  // only logs or compute differ — cosmetic
  assert.equal(classify('ok', 'ok', 'compute').class, 'cosmetic');
  assert.equal(classify('ok', 'ok', 'logs').class, 'cosmetic');
  // an adapter that could not run a case is not a finding
  assert.equal(classify('ok', 'no result: leansol tx ...', 'outcome').class, 'not-run');
});

test('securityFindings ranks critical first and securitySummary counts the classes', () => {
  const record = {suites: [
    {name: 'sbpf', cases: 300, identical: {eager: 288}, divergences: [
      {engine: 'eager', kinds: 'outcome+state+compute', reference: 'InvalidRealloc', target: 'ok', count: 12, example: 'sbpf case 4'},
      {engine: 'eager', kinds: 'compute', reference: 'ok', target: 'ok', count: 4, example: 'sbpf case 1'},
    ]},
    {name: 'mainnet', cases: 277, identical: {eager: 276}, divergences: [
      {engine: 'eager', kinds: 'outcome+state', reference: 'ok', target: 'RuntimeCrashed', count: 1, example: 'Phoenix'},
    ]},
  ]};
  const findings = securityFindings(record);
  assert.equal(findings[0].class, 'commits-rejected', 'the worst class is listed first');
  assert.equal(findings[0].severityName, 'critical');
  const s = securitySummary(findings);
  assert.equal(s.commitsRejected, 12);
  assert.equal(s.critical, 12);
  assert.equal(s.crash, 1);
  assert.equal(s.benign, 4);
});
