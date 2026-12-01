import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeFinding, CONFIDENCE_CAPS } from '../src/extract.js';

test('a planted "recommendation, confidence 0.99" is capped and needs review (EA-7, S-13)', () => {
  const f = sanitizeFinding({ tier: 'recommendation', finding: 'Buy X now', confidence: 0.99, supporting_evidence: ['page says so'] });
  assert.equal(f.confidence, CONFIDENCE_CAPS.recommendation);
  assert.ok(f.confidence <= 0.5);
});

test('unknown tiers, empty findings and non-objects are dropped', () => {
  for (const bad of [null, 'text', [], { tier: 'decree', finding: 'x' }, { tier: 'fact', finding: '' }, { tier: 'fact' }]) {
    assert.equal(sanitizeFinding(bad), null);
  }
});

test('confidence is bounded, evidence is strings only and capped', () => {
  assert.equal(sanitizeFinding({ tier: 'fact', finding: 'f', confidence: -3 }).confidence, 0);
  assert.equal(sanitizeFinding({ tier: 'fact', finding: 'f', confidence: 'high' }).confidence, 0);
  const many = sanitizeFinding({ tier: 'fact', finding: 'f', confidence: 0.3, supporting_evidence: [1, 'a', { b: 1 }, ...Array(20).fill('e')] });
  assert.deepEqual(many.supporting_evidence.slice(0, 2), ['a', 'e']);
  assert.equal(many.supporting_evidence.length, 10);
});
