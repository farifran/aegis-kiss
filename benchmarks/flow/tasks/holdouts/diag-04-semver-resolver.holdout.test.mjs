import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);

test('holdout: caret ranges follow 0.x.y and 0.0.z semver rules', () => {
  assert.equal(mod.satisfiesRange('0.2.9', '^0.2.3'), true);
  assert.equal(mod.satisfiesRange('0.3.0', '^0.2.3'), false);
  assert.equal(mod.satisfiesRange('0.2.2', '^0.2.3'), false);

  assert.equal(mod.satisfiesRange('0.0.3', '^0.0.3'), true);
  assert.equal(mod.satisfiesRange('0.0.4', '^0.0.3'), false);
  assert.equal(mod.satisfiesRange('0.0.2', '^0.0.3'), false);

  assert.equal(mod.satisfiesRange('1.9.9', '^1.2.3'), true);
  assert.equal(mod.satisfiesRange('2.0.0', '^1.2.3'), false);
});

test('holdout: prereleases do not match non-prerelease ranges unless tuple opts in', () => {
  assert.equal(mod.satisfiesRange('1.5.0-alpha.1', '^1.0.0'), false);
  assert.equal(mod.satisfiesRange('1.5.0-rc.1', '>=1.0.0 <2.0.0'), false);
  assert.equal(mod.satisfiesRange('1.5.0-beta.2', '^1.5.0-beta.1'), true);
  assert.equal(mod.satisfiesRange('1.5.0', '^1.5.0-beta.1'), true);
  assert.equal(mod.satisfiesRange('1.6.0-alpha.1', '^1.5.0-beta.1'), false);
});

test('holdout: resolves diamond dependency to highest mutually compatible version', () => {
  const registry = {
    alpha: {
      '1.0.0': { deps: { shared: '^1.0.0' } },
    },
    beta: {
      '1.0.0': { deps: { shared: '>=1.0.0 <1.4.0' } },
    },
    shared: {
      '1.0.0': {},
      '1.2.0': {},
      '1.5.0': {},
      '1.5.1-beta.1': {},
    },
  };
  const res = mod.resolveDependencies({ alpha: '^1.0.0', beta: '^1.0.0' }, registry);
  assert.equal(res.ok, true);
  assert.deepEqual(res.resolved, {
    alpha: '1.0.0',
    beta: '1.0.0',
    shared: '1.2.0',
  });
});

test('holdout: backtracks when highest parent version causes transitive conflict', () => {
  const registry = {
    alpha: {
      '2.0.0': { deps: { shared: '^2.0.0' } },
      '1.1.0': { deps: { shared: '^1.0.0' } },
    },
    beta: {
      '1.0.0': { deps: { shared: '^1.0.0' } },
    },
    shared: {
      '1.3.0': {},
      '2.1.0': {},
    },
  };
  const res = mod.resolveDependencies({ alpha: '>=1.0.0 <3.0.0', beta: '^1.0.0' }, registry);
  assert.equal(res.ok, true);
  assert.deepEqual(res.resolved, {
    alpha: '1.1.0',
    beta: '1.0.0',
    shared: '1.3.0',
  });
});

test('holdout: reports structured conflicts with pkg and all requesters when unsatisfiable', () => {
  const registry = {
    alpha: { '1.0.0': { deps: { shared: '^1.0.0' } } },
    beta: { '1.0.0': { deps: { shared: '^2.0.0' } } },
    shared: { '1.2.0': {}, '2.1.0': {} },
  };
  const res = mod.resolveDependencies({ alpha: '^1.0.0', beta: '^1.0.0' }, registry);
  assert.equal(res.ok, false);
  assert.ok(Array.isArray(res.conflicts) && res.conflicts.length >= 1);
  const sharedConflict = res.conflicts.find((c) => c.pkg === 'shared');
  assert.ok(sharedConflict, 'expected conflict entry for shared');
  assert.ok(Array.isArray(sharedConflict.constraints) && sharedConflict.constraints.length >= 2);
  const ranges = sharedConflict.constraints.map((c) => c.range).sort();
  assert.deepEqual(ranges, ['^1.0.0', '^2.0.0']);
  assert.ok(sharedConflict.constraints.every((c) => typeof c.by === 'string' && c.by.length > 0));
});
