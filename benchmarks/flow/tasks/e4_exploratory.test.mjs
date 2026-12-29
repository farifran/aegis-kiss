import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { runBenchmarkSuite } from '../driver.mjs';
import { validateTaskManifest } from '../ledger.mjs';

const tasksDir = import.meta.dirname;
const manifestPath = resolve(tasksDir, 'e4_exploratory.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const forbiddenDemandTokens = [
  'src/', '.mjs', 'currentStreak', 'habitSummary', 'allocateOrder', 'pickingPlan',
  'supportDeadline', 'ticketSummary',
];

function stripTestEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT'));
}

function materializeSeed(task) {
  const dir = mkdtempSync(resolve(tmpdir(), `aegis-e4-seed-${task.id}-`));
  for (const [rel, content] of Object.entries(task.seed)) {
    const target = resolve(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  return dir;
}

test('E4 manifest: large unnamed-file tasks, no holdout leak in seed or demand', () => {
  validateTaskManifest(manifest);
  assert.equal(manifest.tasks.length, 3);
  for (const task of manifest.tasks) {
    assert.ok(existsSync(resolve(tasksDir, task.holdoutFile)), `missing holdout ${task.id}`);
    assert.ok(Object.keys(task.seed).length >= 40, `seed too small ${task.id}`);
    const joinedSeed = Object.entries(task.seed).map(([k, v]) => `${k}\n${v}`).join('\n');
    assert.equal(joinedSeed.includes('holdout'), false, `seed leaks holdout ${task.id}`);
    for (const token of forbiddenDemandTokens) {
      assert.equal(task.demand.includes(token), false, `demand names ${token} in ${task.id}`);
    }
  }
});

test('E4 seeds green-on-base and red-on-base', () => {
  for (const task of manifest.tasks) {
    const dir = materializeSeed(task);
    try {
      const [cmd, ...args] = task.productTestCommand;
      const base = spawnSync(cmd, args, { cwd: dir, env: stripTestEnv(), encoding: 'utf8' });
      assert.equal(base.status, 0, `base failed ${task.id}\n${base.stdout}\n${base.stderr}`);
      const holdout = spawnSync(process.execPath, ['--test', resolve(tasksDir, task.holdoutFile)], {
        cwd: dir,
        env: { ...stripTestEnv(), AEGIS_BENCH_WORKSPACE: dir },
        encoding: 'utf8',
      });
      assert.notEqual(holdout.status, 0, `holdout vacuously green ${task.id}`);
      assert.match(`${holdout.stdout}\n${holdout.stderr}`, /fail\s+[1-9]\d*/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('E4 dry-run schedules 3 pairs with hash parity and zero spend', async () => {
  const dry = await runBenchmarkSuite({ manifestPath, dryRun: true, seed: 'aegis-e4' });
  assert.equal(dry.plan.live_spend, 0);
  assert.equal(dry.plan.scheduled_runs.length, 6);
  const byTask = new Map();
  for (const entry of dry.plan.scheduled_runs) {
    if (byTask.has(entry.task_id)) assert.equal(entry.task_hash, byTask.get(entry.task_id));
    else byTask.set(entry.task_id, entry.task_hash);
  }
});
