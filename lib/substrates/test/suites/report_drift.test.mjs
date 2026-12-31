import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { deriveTrustState } from '../../../lib/trust_state.mjs';
import { formatCheckReportMarkdown, formatCheckReportSummary, validateCheckReceipt } from '../../../lib/check_report.mjs';
import { canonicalDigest } from '../../../lib/canonical_json.mjs';
import { runAegisCli, sealAndCheckCalcRepo as sealAndCheckRepo, writeFileDeep } from '../_helpers.mjs';
import { createCalcRepo } from '../_calc_repo.mjs';

async function sealCheckAndCommitRepo(repo) {
  await sealAndCheckRepo(repo);
  execFileSync('git', ['add', 'src/calc.mjs', 'src/calc.test.mjs'], { cwd: repo, encoding: 'utf8' });
  execFileSync('git', ['commit', '-q', '-m', 'feat: refine add'], { cwd: repo, encoding: 'utf8' });
}

test('AC-1: report pós-commit limpo mantém VERIFIED e scenarioTrace', async () => {
  const repo = createCalcRepo('aegis-report-drift-');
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
  const repo = createCalcRepo('aegis-report-drift-');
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
  const repo = createCalcRepo('aegis-report-drift-');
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
  const repo = createCalcRepo('aegis-report-drift-');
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
  const repo = createCalcRepo('aegis-report-drift-');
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
  const repo = createCalcRepo('aegis-report-drift-');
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

test('AC-4: resumo não chama trace failed/skipped de aprovado e aponta para o bruto', () => {
  const report = {
    schema: 'aegis.report.v1',
    head: { sha: 'a'.repeat(40), treeSha: 'c'.repeat(40), subject: 'x', files: ['a.mjs'] },
    workingTreeClean: true,
    architectureDigest: 'f'.repeat(64),
    contract: { present: true, risk: 'normal', sealed: true, digest: 'd'.repeat(64) },
    lastCheck: {
      schema: 'aegis.check_pass.v3', stateDigest: 'b'.repeat(64), treeSha: 'c'.repeat(40), treeMatchesHead: true,
      scenarioTrace: [
        { id: 'AC-1', status: 'passed', file: 't.mjs', title: 'AC-1 ok' },
        { id: 'AC-2', status: 'failed', file: 't.mjs', title: 'AC-2 falhou' },
        { id: 'AC-3', status: 'skipped', file: 't.mjs', title: 'AC-3 pulado' },
      ],
    },
    review: { verdict: 'PASS', reviewerId: 'r', reviewDigest: 'e'.repeat(64) },
    trust: { overall: 'VERIFIED', authorityScope: 'LOCAL_NON_DRIFT', mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED' } },
    apiSurface: { baseRef: 'a'.repeat(40), filesAnalyzed: 1, added: [], removed: [], kindChanged: [], signatureChanged: [], acknowledgedCount: 0, breakingCount: 2 },
    limits: ['limite'],
  };
  report.reportDigest = canonicalDigest(report);
  const summary = formatCheckReportSummary(report);
  assert.ok(summary.includes('AC aprovados: AC-1'), summary);
  assert.ok(!summary.includes('AC aprovados: AC-1, AC-2'), summary);
  assert.ok(summary.includes('AC-2(failed)') && summary.includes('AC-3(skipped)'), summary);
  assert.ok(summary.includes('report --json'), summary);
  assert.ok(summary.includes('quebras de API não reconhecidas: 2'), summary);
  assert.ok(formatCheckReportMarkdown(report).includes('report --json'));
  const receipt = validateCheckReceipt({ receipt: report, headSha: 'a'.repeat(40), architectureDigest: 'f'.repeat(64), headTreeSha: 'c'.repeat(40) });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.summary.scenarioCount, 1);
  const failedOnly = structuredClone(report);
  failedOnly.lastCheck.scenarioTrace = [{ id: 'AC-9', status: 'failed', file: 't.mjs', title: 'AC-9 falhou' }];
  delete failedOnly.reportDigest;
  failedOnly.reportDigest = canonicalDigest(failedOnly);
  const failedReceipt = validateCheckReceipt({ receipt: failedOnly, headSha: 'a'.repeat(40), architectureDigest: 'f'.repeat(64), headTreeSha: 'c'.repeat(40) });
  assert.equal(failedReceipt.summary.scenarioCount, 0);
  assert.ok(failedReceipt.unverified.includes('ac_test_mapping'), JSON.stringify(failedReceipt.unverified));
});
