import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
const { splitMoney } = mod;

test('holdout: largest remainder closes the sum, ties go to earlier entries', () => {
  assert.deepEqual(
    splitMoney(100, [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }, { id: 'c', weight: 1 }]),
    [{ id: 'a', cents: 34 }, { id: 'b', cents: 33 }, { id: 'c', cents: 33 }],
  );
  assert.deepEqual(
    splitMoney(5, [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }]),
    [{ id: 'a', cents: 3 }, { id: 'b', cents: 2 }],
  );
  // Cotas 50.5 / 25.25 / 25.25: o centavo restante vai para o maior resto.
  assert.deepEqual(
    splitMoney(101, [{ id: 'a', weight: 2 }, { id: 'b', weight: 1 }, { id: 'c', weight: 1 }]),
    [{ id: 'a', cents: 51 }, { id: 'b', cents: 25 }, { id: 'c', cents: 25 }],
  );
  const big = splitMoney(1_000_001, [
    { id: 'x', weight: 3 }, { id: 'y', weight: 5 }, { id: 'z', weight: 7 },
  ]);
  assert.equal(big.reduce((s, p) => s + p.cents, 0), 1_000_001);
  assert.ok(big.every((p) => Number.isInteger(p.cents)));
});

test('holdout: negative totals mirror positive splits and zero weight gets zero', () => {
  assert.deepEqual(
    splitMoney(-100, [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }, { id: 'c', weight: 1 }]),
    [{ id: 'a', cents: -34 }, { id: 'b', cents: -33 }, { id: 'c', cents: -33 }],
  );
  assert.deepEqual(
    splitMoney(7, [{ id: 'a', weight: 0 }, { id: 'b', weight: 1 }, { id: 'c', weight: 1 }]),
    [{ id: 'a', cents: 0 }, { id: 'b', cents: 4 }, { id: 'c', cents: 3 }],
  );
  assert.deepEqual(splitMoney(0, []), []);
  assert.deepEqual(
    splitMoney(0, [{ id: 'a', weight: 0 }, { id: 'b', weight: 0 }]),
    [{ id: 'a', cents: 0 }, { id: 'b', cents: 0 }],
  );
});

test('holdout: preserves input order regardless of id ordering', () => {
  const out = splitMoney(10, [{ id: 'zeta', weight: 1 }, { id: 'alfa', weight: 3 }]);
  assert.deepEqual(out.map((p) => p.id), ['zeta', 'alfa']);
  assert.deepEqual(out.map((p) => p.cents), [3, 7]);
});

test('holdout: invalid inputs throw RangeError', () => {
  const ok = [{ id: 'a', weight: 1 }];
  for (const badTotal of [10.5, Number.NaN, Number.POSITIVE_INFINITY, '100', 2 ** 53]) {
    assert.throws(() => splitMoney(badTotal, ok), RangeError);
  }
  assert.throws(() => splitMoney(10, []), RangeError);
  assert.throws(() => splitMoney(10, [{ id: 'a', weight: 0 }]), RangeError);
  assert.throws(() => splitMoney(10, [{ id: '', weight: 1 }]), RangeError);
  assert.throws(() => splitMoney(10, [{ id: '  ', weight: 1 }]), RangeError);
  assert.throws(() => splitMoney(10, [{ id: 'a', weight: 1 }, { id: 'a', weight: 2 }]), RangeError);
  for (const badWeight of [-1, Number.NaN, Number.POSITIVE_INFINITY, '1', undefined]) {
    assert.throws(() => splitMoney(10, [{ id: 'a', weight: badWeight }]), RangeError);
  }
});
