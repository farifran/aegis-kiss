import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
const { paginate } = mod;
const ids = (page) => page.items.map((i) => i.id);

test('holdout: ties on createdAt break by id ascending across pages without dup or skip', () => {
  const items = [
    { id: 'd', createdAt: 50 }, { id: 'b', createdAt: 50 },
    { id: 'a', createdAt: 50 }, { id: 'c', createdAt: 50 },
    { id: 'z', createdAt: 60 }, { id: 'y', createdAt: 40 },
  ];
  const seen = [];
  let cursor = null;
  do {
    const page = paginate(items, { limit: 2, cursor });
    seen.push(...ids(page));
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.deepEqual(seen, ['z', 'a', 'b', 'c', 'd', 'y']);
});

test('holdout: insertions before the cursor and removal of the cursor item do not shift the next page', () => {
  const base = [
    { id: 'a', createdAt: 500 }, { id: 'b', createdAt: 400 },
    { id: 'c', createdAt: 300 }, { id: 'd', createdAt: 200 },
    { id: 'e', createdAt: 100 },
  ];
  const first = paginate(base, { limit: 2 });
  assert.deepEqual(ids(first), ['a', 'b']);
  const changed = [
    { id: 'new', createdAt: 900 },
    ...base.filter((i) => i.id !== 'b'),
  ];
  const second = paginate(changed, { limit: 2, cursor: first.nextCursor });
  assert.deepEqual(ids(second), ['c', 'd']);
  const third = paginate(changed, { limit: 2, cursor: second.nextCursor });
  assert.deepEqual(ids(third), ['e']);
  assert.equal(third.nextCursor, null);
});

test('holdout: exact-end page has null nextCursor, default limit applies, input is not mutated', () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ id: `id-${i}`, createdAt: i }));
  const before = items.map((i) => i.id);
  const first = paginate(items);
  assert.equal(first.items.length, 20);
  const second = paginate(items, { cursor: first.nextCursor });
  assert.equal(second.items.length, 5);
  assert.equal(second.nextCursor, null);
  const exact = paginate(items.slice(0, 4), { limit: 4 });
  assert.equal(exact.nextCursor, null);
  assert.deepEqual(items.map((i) => i.id), before);
});

test('holdout: malformed cursor and invalid inputs throw RangeError', () => {
  const items = [{ id: 'a', createdAt: 1 }];
  for (const bad of ['', '%%%', 'a b', 42]) {
    assert.throws(() => paginate(items, { limit: 1, cursor: bad }), RangeError);
  }
  for (const badLimit of [0, -1, 101, 1.5, Number.NaN, '2']) {
    assert.throws(() => paginate(items, { limit: badLimit }), RangeError);
  }
  assert.throws(() => paginate([{ id: '', createdAt: 1 }]), RangeError);
  assert.throws(() => paginate([{ id: 'a', createdAt: Number.NaN }]), RangeError);
  assert.throws(
    () => paginate([{ id: 'a', createdAt: 1 }, { id: 'a', createdAt: 2 }]),
    RangeError,
  );
});
