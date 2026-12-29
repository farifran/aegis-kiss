import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
const { evaluateFlag } = mod;

test('holdout: kill switch beats user override, user beats segment, segment order follows context', () => {
  const flag = {
    key: 'beta', default: false, killSwitch: true,
    userOverrides: { u1: true },
    segmentOverrides: { vip: true, interno: false },
  };
  assert.deepEqual(
    evaluateFlag(flag, { userId: 'u1', segments: ['vip'] }),
    { value: false, source: 'kill-switch', ruleId: null },
  );
  const live = { ...flag, killSwitch: false };
  assert.deepEqual(
    evaluateFlag(live, { userId: 'u1', segments: ['interno'] }),
    { value: true, source: 'user-override', ruleId: null },
  );
  assert.deepEqual(
    evaluateFlag(live, { userId: 'u2', segments: ['interno', 'vip'] }),
    { value: false, source: 'segment-override', ruleId: null },
  );
  assert.deepEqual(
    evaluateFlag(live, { userId: 'u2', segments: ['vip', 'interno'] }),
    { value: true, source: 'segment-override', ruleId: null },
  );
});

test('holdout: first matching rule wins, list conditions match any, missing attribute does not match', () => {
  const flag = {
    key: 'preco', default: false,
    rules: [
      { id: 'br-pro', when: { country: 'BR', plan: ['pro', 'team'] }, value: true },
      { id: 'br', when: { country: 'BR' }, value: false },
      { when: {}, value: true },
    ],
  };
  assert.deepEqual(
    evaluateFlag(flag, { attributes: { country: 'BR', plan: 'team' } }),
    { value: true, source: 'rule', ruleId: 'br-pro' },
  );
  assert.deepEqual(
    evaluateFlag(flag, { attributes: { country: 'BR', plan: 'free' } }),
    { value: false, source: 'rule', ruleId: 'br' },
  );
  assert.deepEqual(
    evaluateFlag(flag, { attributes: { plan: 'pro' } }),
    { value: true, source: 'rule', ruleId: null },
  );
  const segFirst = { ...flag, segmentOverrides: { vip: false } };
  assert.deepEqual(
    evaluateFlag(segFirst, { segments: ['vip'], attributes: { country: 'BR', plan: 'pro' } }),
    { value: false, source: 'segment-override', ruleId: null },
  );
});

test('holdout: rollout bounds, determinism, rule precedence over rollout, no user falls to default', () => {
  const base = { key: 'roll', default: true };
  assert.deepEqual(
    evaluateFlag({ ...base, percentage: 0 }, { userId: 'u1' }),
    { value: false, source: 'rollout', ruleId: null },
  );
  assert.deepEqual(
    evaluateFlag({ ...base, default: false, percentage: 100 }, { userId: 'u1' }),
    { value: true, source: 'rollout', ruleId: null },
  );
  const half = { ...base, percentage: 50 };
  const first = evaluateFlag(half, { userId: 'usuario-fixo' });
  assert.equal(first.source, 'rollout');
  assert.deepEqual(evaluateFlag(half, { userId: 'usuario-fixo' }), first);
  assert.deepEqual(
    evaluateFlag({ ...base, percentage: 100 }, {}),
    { value: true, source: 'default', ruleId: null },
  );
  assert.deepEqual(
    evaluateFlag(
      { ...base, percentage: 100, rules: [{ id: 'off', when: {}, value: false }] },
      { userId: 'u1' },
    ),
    { value: false, source: 'rule', ruleId: 'off' },
  );
});

test('holdout: invalid flag config throws RangeError and inputs are not mutated', () => {
  assert.throws(() => evaluateFlag({ key: '', default: true }), RangeError);
  assert.throws(() => evaluateFlag({ key: 'x', default: 'sim' }), RangeError);
  assert.throws(() => evaluateFlag({ key: 'x', default: true, percentage: 101 }), RangeError);
  assert.throws(() => evaluateFlag({ key: 'x', default: true, percentage: -1 }), RangeError);
  assert.throws(
    () => evaluateFlag({ key: 'x', default: true, userOverrides: { u1: 'yes' } }, { userId: 'u1' }),
    RangeError,
  );
  assert.throws(
    () => evaluateFlag({ key: 'x', default: true, rules: [{ when: {}, value: 1 }] }),
    RangeError,
  );
  const flag = Object.freeze({
    key: 'x', default: false,
    segmentOverrides: Object.freeze({ vip: true }),
    rules: Object.freeze([Object.freeze({ id: 'r', when: Object.freeze({}), value: false })]),
  });
  const context = Object.freeze({ userId: 'u1', segments: Object.freeze(['vip']) });
  assert.deepEqual(evaluateFlag(flag, context), { value: true, source: 'segment-override', ruleId: null });
});
