import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { runBenchmarkSuite } from '../driver.mjs';
import { hashManifest, validateTaskManifest } from '../ledger.mjs';

const tasksDir = import.meta.dirname;
const manifestPath = resolve(tasksDir, 'diag_v1_screening.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

function stripTestEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT'),
  );
}

function materializeSeed(task) {
  const dir = mkdtempSync(resolve(tmpdir(), `aegis-seed-check-${task.id}-`));
  for (const [rel, content] of Object.entries(task.seed)) {
    const target = resolve(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  return dir;
}

const FROZEN_MANIFEST_HASH = 'a83df890ae81919ac7aa0016de26f6bebc9a6ea35d784c28bc7aa2557e68c49d';

test('manifest validates against aegis.flow_tasks.v1 with 6 unique unseen screening tasks', () => {
  validateTaskManifest(manifest);
  assert.equal(manifest.tasks.length, 6);
  const digest = hashManifest(manifest);
  assert.equal(digest, FROZEN_MANIFEST_HASH);
  for (const task of manifest.tasks) {
    assert.ok(existsSync(resolve(tasksDir, task.holdoutFile)), `missing holdout for ${task.id}`);
    assert.ok(Object.keys(task.seed).length >= 7, `expected multi-file seed (>=7 files) for ${task.id}`);
    const joinedSeed = Object.entries(task.seed).map(([k, v]) => `${k}\n${v}`).join('\n');
    assert.equal(joinedSeed.includes('holdout'), false, `seed leaks holdout reference in ${task.id}`);
  }
});

test('all 6 seeds are green-on-base (product tests pass) and red-on-base (blind holdout fails)', () => {
  for (const task of manifest.tasks) {
    const dir = materializeSeed(task);
    try {
      const [cmd, ...args] = task.productTestCommand;
      const baseRes = spawnSync(cmd, args, {
        cwd: dir,
        env: stripTestEnv(),
        encoding: 'utf8',
      });
      assert.equal(
        baseRes.status,
        0,
        `seed baseline tests failed for ${task.id}:\n${baseRes.stdout}\n${baseRes.stderr}`,
      );

      const holdoutAbs = resolve(tasksDir, task.holdoutFile);
      const holdoutRes = spawnSync(process.execPath, ['--test', holdoutAbs], {
        cwd: dir,
        env: { ...stripTestEnv(), AEGIS_BENCH_WORKSPACE: dir },
        encoding: 'utf8',
      });
      assert.notEqual(
        holdoutRes.status,
        0,
        `blind holdout passed vacuously on unmodified seed for ${task.id}!`,
      );
      assert.match(
        `${holdoutRes.stdout}\n${holdoutRes.stderr}`,
        /fail\s+[1-9]\d*/u,
        `expected explicit failing holdout test count for ${task.id}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('driver dry-run and offline mock run preserve identical task_hash across arms with $0 spend', async () => {
  const dry = await runBenchmarkSuite({ manifestPath, dryRun: true, seed: 'aegis-diag-v1' });
  assert.equal(dry.plan.live_spend, 0);
  assert.equal(dry.plan.scheduled_runs.length, 12);

  const hashByTask = new Map();
  for (const entry of dry.plan.scheduled_runs) {
    if (hashByTask.has(entry.task_id)) {
      assert.equal(entry.task_hash, hashByTask.get(entry.task_id));
    } else {
      hashByTask.set(entry.task_id, entry.task_hash);
    }
  }

  // Run 1 pair with offline no-op mock to confirm task_hash parity and false_green detection on no_aegis
  const mockRes = await runBenchmarkSuite({
    manifestPath,
    only: 'diag-01-cron-window',
    runner: 'mock',
    maxUsd: 1,
    seed: 'aegis-diag-v1',
    mockHandler: async () => ({
      exitCode: 0,
      usd: 0,
      tokens: { input_fresh: 10, input_cached: 0, input_cache_write: 0, output: 5, reasoning: 0 },
      llmTurns: 1,
      toolCalls: 0,
    }),
  });
  assert.equal(mockRes.records.length, 2);
  for (const rec of mockRes.records) {
    assert.equal(rec.task_hash, hashByTask.get('diag-01-cron-window'));
    assert.equal(rec.manifest_hash, dry.plan.manifest_hash);
    assert.equal(rec.holdout, false);
    if (rec.arm === 'no_aegis') assert.equal(rec.false_green, true);
    if (rec.arm === 'current') assert.equal(rec.close, false);
  }
});
