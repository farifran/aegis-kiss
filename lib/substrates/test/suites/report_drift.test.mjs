import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { deriveTrustState } from '../../../lib/trust_state.mjs';
import { initGitRepo, runAegisCli, sealContractInTest } from '../_helpers.mjs';

function writeFileDeep(baseDir, relPath, content) {
  const target = resolve(baseDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function createReportDriftRepo() {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-report-drift-'));
  writeFileDeep(dir, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    lintCommand: null,
    typecheckCommand: null,
  }, null, 2));
  writeFileDeep(dir, 'ARCHITECTURE.md', '# Arch\n- `R1` [hard]: regra base.\n');
  writeFileDeep(dir, '.gitignore', 'node_modules\n.harness/runtime/\n');
  writeFileDeep(dir, 'src/calc.mjs', 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileDeep(dir, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
    "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); });",
  ].join('\n') + '\n');
  initGitRepo(dir, { message: 'base commit' });
  return dir;
}

function validContractText() {
  return [
    '# Contrato',
    '',
    '## Escopo',
    '- Ajustar add em src/calc.mjs.',
    '',
    '## Arquivos',
    '- `src/calc.mjs`',
    '- `src/calc.test.mjs`',
    '',
    '## Decisões',
    '- Risco: normal',
    '',
    '## Casos de prova',
    '### AC-1: soma positivos',
    '- Dado: dois inteiros positivos',
    '- Quando: add(2, 3) é chamado',
    '- Então: retorna 5',
    '### AC-2: soma com zero',
    '- Dado: inteiro e zero',
    '- Quando: add(4, 0) é chamado',
    '- Então: retorna 4',
    '',
  ].join('\n');
}

async function sealAndCheckRepo(repo) {
  assert.equal(runAegisCli(repo, ['brief', 'ajustar add em src/calc.mjs']).status, 0);
  writeFileDeep(repo, '.harness/runtime/contract.md', validContractText());
  assert.equal(runAegisCli(repo, ['record-review', 'PASS']).status, 0);
  assert.equal((await sealContractInTest(repo)).status, 0);
  writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
  writeFileDeep(repo, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
    "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); assert.equal(add(0, 0), 0); });",
  ].join('\n') + '\n');
  const checkRes = runAegisCli(repo, ['check']);
  assert.equal(checkRes.status, 0, checkRes.stdout + checkRes.stderr);
}

async function sealCheckAndCommitRepo(repo) {
  await sealAndCheckRepo(repo);
  execFileSync('git', ['add', 'src/calc.mjs', 'src/calc.test.mjs'], { cwd: repo, encoding: 'utf8' });
  execFileSync('git', ['commit', '-q', '-m', 'feat: refine add'], { cwd: repo, encoding: 'utf8' });
}

test('AC-1: report pós-commit limpo mantém VERIFIED e scenarioTrace', async () => {
  const repo = createReportDriftRepo();
  try {
    await sealCheckAndCommitRepo(repo);
    const res = runAegisCli(repo, ['report', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.workingTreeClean, true);
    assert.equal(report.trust.mechanical.check, 'VERIFIED');
    assert.equal(report.trust.mechanical.treeMatchesHead, true);
    assert.equal(report.trust.overall, 'VERIFIED');
    assert.deepEqual(report.lastCheck.scenarioTrace, [
      { id: 'AC-1', status: 'passed', file: 'src/calc.test.mjs', title: 'AC-1: soma positivos' },
      { id: 'AC-2', status: 'passed', file: 'src/calc.test.mjs', title: 'AC-2: soma com zero' },
    ]);
    const snapshot = deriveTrustState({ repositoryRoot: repo, mode: 'report' });
    assert.equal(snapshot.trust.mechanical.check, 'VERIFIED');
    assert.deepEqual(snapshot.contract.scenarioTrace, report.lastCheck.scenarioTrace);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: drift local pós-commit invalida report e limpa scenarioTrace', async () => {
  const repo = createReportDriftRepo();
  try {
    await sealCheckAndCommitRepo(repo);
    writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b) + 1;\n}\n');
    const res = runAegisCli(repo, ['report', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.workingTreeClean, false);
    assert.equal(report.trust.mechanical.treeMatchesHead, true);
    assert.equal(report.trust.mechanical.check, 'STALE');
    assert.equal(report.trust.overall, 'STALE');
    const snapshot = deriveTrustState({ repositoryRoot: repo, mode: 'report' });
    assert.equal(snapshot.trust.mechanical.check, 'STALE');
    assert.equal(snapshot.contract.scenarioTrace, null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: arquivo não rastreado gera drift em report e remoção restaura VERIFIED', async () => {
  const repo = createReportDriftRepo();
  try {
    await sealCheckAndCommitRepo(repo);
    const untrackedPath = resolve(repo, 'src/untracked.mjs');
    writeFileDeep(repo, 'src/untracked.mjs', 'export const noise = 1;\n');
    const dirty = deriveTrustState({ repositoryRoot: repo, mode: 'report' });
    assert.equal(dirty.trust.mechanical.check, 'STALE');
    assert.equal(dirty.trust.overall, 'STALE');
    assert.equal(dirty.contract.scenarioTrace, null);
    rmSync(untrackedPath);
    const clean = deriveTrustState({ repositoryRoot: repo, mode: 'report' });
    assert.equal(clean.trust.mechanical.check, 'VERIFIED');
    assert.equal(clean.trust.overall, 'VERIFIED');
    assert.equal(clean.contract.scenarioTrace.length, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-1: status/guard/next pós-commit limpo converge para VERIFIED e complete', async () => {
  const repo = createReportDriftRepo();
  try {
    await sealCheckAndCommitRepo(repo);
    const snapshot = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(snapshot.state, 'READY_TO_COMMIT');
    assert.equal(snapshot.trust.overall, 'VERIFIED');
    assert.equal(snapshot.trust.mechanical.check, 'VERIFIED');
    assert.equal(snapshot.trust.mechanical.treeMatchesHead, true);
    assert.equal(snapshot.trust.mechanical.usedExpensiveTree, false);
    assert.equal(snapshot.contract.scenarioTrace.length, 2);
    assert.equal(snapshot.nextAction.kind, 'complete');
    const guardRes = runAegisCli(repo, ['guard-path', 'src/calc.mjs', '--json']);
    assert.equal(guardRes.status, 0, guardRes.stderr);
    const guard = JSON.parse(guardRes.stdout);
    assert.equal(guard.allowed, true);
    assert.equal(guard.state, 'READY_TO_COMMIT');
    assert.equal(guard.nextAction.kind, 'complete');
    const nextRes = runAegisCli(repo, ['next', '--json']);
    assert.equal(nextRes.status, 0, nextRes.stderr);
    const next = JSON.parse(nextRes.stdout);
    assert.equal(next.actor, 'done');
    assert.equal(next.state, 'READY_TO_COMMIT');
    assert.equal(next.next.kind, 'complete');
    assert.equal(next.expected, null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: drift local pós-commit mantém status/guard em STALE e IMPLEMENTING', async () => {
  const repo = createReportDriftRepo();
  try {
    await sealCheckAndCommitRepo(repo);
    const committedSource = 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n';
    writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b) + 1;\n}\n');
    const dirty = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(dirty.state, 'IMPLEMENTING');
    assert.equal(dirty.trust.overall, 'STALE');
    assert.equal(dirty.trust.mechanical.check, 'STALE');
    assert.equal(dirty.trust.mechanical.usedExpensiveTree, false);
    assert.equal(dirty.contract.scenarioTrace, null);
    assert.equal(dirty.nextAction.kind, 'run_check');
    const guardRes = runAegisCli(repo, ['guard-path', 'src/calc.mjs', '--json']);
    const guard = JSON.parse(guardRes.stdout);
    assert.equal(guard.state, 'IMPLEMENTING');
    assert.equal(guard.nextAction.kind, 'run_check');
    writeFileDeep(repo, 'src/calc.mjs', committedSource);
    const restored = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(restored.state, 'READY_TO_COMMIT');
    assert.equal(restored.trust.overall, 'VERIFIED');
    assert.equal(restored.trust.mechanical.check, 'VERIFIED');
    assert.equal(restored.trust.mechanical.treeMatchesHead, true);
    assert.equal(restored.nextAction.kind, 'complete');
    assert.equal(restored.contract.scenarioTrace.length, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: pré-commit mantém verify_staged e commit converge para complete sem novo check', async () => {
  const repo = createReportDriftRepo();
  try {
    await sealAndCheckRepo(repo);
    const before = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(before.state, 'READY_TO_COMMIT');
    assert.equal(before.trust.overall, 'VERIFIED');
    assert.equal(before.trust.mechanical.check, 'VERIFIED');
    assert.equal(before.trust.mechanical.treeMatchesHead, false);
    assert.equal(before.trust.mechanical.usedExpensiveTree, false);
    assert.equal(before.nextAction.kind, 'verify_staged');
    assert.equal(before.contract.scenarioTrace.length, 2);
    execFileSync('git', ['add', 'src/calc.mjs', 'src/calc.test.mjs'], { cwd: repo, encoding: 'utf8' });
    const stagedRes = runAegisCli(repo, ['verify-staged']);
    assert.equal(stagedRes.status, 0, stagedRes.stdout + stagedRes.stderr);
    execFileSync('git', ['commit', '-q', '-m', 'feat: refine add'], { cwd: repo, encoding: 'utf8' });
    const after = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(after.state, 'READY_TO_COMMIT');
    assert.equal(after.trust.overall, 'VERIFIED');
    assert.equal(after.trust.mechanical.check, 'VERIFIED');
    assert.equal(after.trust.mechanical.treeMatchesHead, true);
    assert.equal(after.trust.mechanical.usedExpensiveTree, false);
    assert.equal(after.nextAction.kind, 'complete');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
