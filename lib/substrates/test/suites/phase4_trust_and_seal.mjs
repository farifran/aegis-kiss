import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { buildCheckReport, formatCheckReportMarkdown, formatCheckReportSummary } from '../../../lib/check_report.mjs';
import { computeContractSemanticDigest } from '../../../lib/contract_verifier.mjs';
import { evaluateGuardPath } from '../../../lib/path_guard.mjs';
import {
  AUTHORITY_SCOPE_LOCAL,
  buildActionEnvelope,
  deriveOverallTrust,
  deriveTrustState,
  formatTrustExplanation,
} from '../../../lib/trust_state.mjs';
import { initGitRepo, runAegisCli } from '../_helpers.mjs';

function writeFileDeep(baseDir, relPath, content) {
  const target = resolve(baseDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function createPhase4Repo() {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-phase4a-'));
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
  execFileSync('git', ['branch', 'base-ref'], { cwd: dir, encoding: 'utf8' });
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

function listGitObjectFiles(repo) {
  const objectsDir = resolve(repo, '.git/objects');
  const out = [];
  for (const entry of readdirSync(objectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'info' || entry.name === 'pack') continue;
    for (const file of readdirSync(resolve(objectsDir, entry.name))) {
      out.push(`${entry.name}/${file}`);
    }
  }
  return out.sort();
}

function sealAndCheckRepo(repo) {
  assert.equal(runAegisCli(repo, ['brief', 'ajustar add em src/calc.mjs']).status, 0);
  writeFileDeep(repo, '.harness/runtime/contract.md', validContractText());
  assert.equal(runAegisCli(repo, ['record-review', 'PASS']).status, 0);
  assert.equal(runAegisCli(repo, ['verify-contract']).status, 0);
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

test('AC-1: latice monotônica e separação epistêmica em deriveOverallTrust e deriveTrustState', () => {
  const cases = [
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'VERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'NOT_REQUIRED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'VERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'NOT_REQUIRED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'high' }, expected: 'UNVERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'NOT_REQUIRED', reviewS4_2: 'NOT_REQUIRED' }, risk: null }, expected: 'UNVERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'NOT_REQUIRED', reviewS4_2: 'NOT_REQUIRED' } }, expected: 'UNVERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: null, reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'UNVERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'UNVERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED' }, risk: 'normal' }, expected: 'UNVERIFIED' },
    { input: { mechanical: { check: 'UNVERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'ATTESTED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'UNVERIFIED', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'UNVERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'UNVERIFIED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'high' }, expected: 'UNVERIFIED' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'STALE', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'STALE' },
    { input: { mechanical: { check: 'STALE' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'STALE' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'LEGACY_V1', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'INVALID' },
    { input: { mechanical: { check: 'VERIFIED' }, attestations: { contractSeal: 'VERIFIED', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'INVALID' },
    { input: { mechanical: { check: 'BOGUS' }, attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' }, risk: 'normal' }, expected: 'INVALID' },
    { input: null, expected: 'UNVERIFIED' },
    { input: undefined, expected: 'UNVERIFIED' },
  ];

  for (const row of cases) {
    const out = deriveOverallTrust(row.input);
    assert.equal(out.overall, row.expected, `esperado ${row.expected} para ${JSON.stringify(row.input)}`);
    assert.equal(out.authorityScope, AUTHORITY_SCOPE_LOCAL);
    for (const val of Object.values(out.attestations)) {
      assert.notEqual(val, 'VERIFIED', 'nenhum atestado pode receber VERIFIED');
    }
  }

  const repo = createPhase4Repo();
  try {
    writeFileDeep(repo, '.harness/runtime/contract.md', validContractText());
    writeFileDeep(repo, '.harness/runtime/last-check.json', '{corrupt json\n');
    const snap = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(snap.trust.overall, 'INVALID');
    assert.equal(snap.trust.mechanical.check, 'INVALID');
    assert.equal(snap.trust.authorityScope, AUTHORITY_SCOPE_LOCAL);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: fronteira de custo barato em guard/status e consistência entre superfícies', () => {
  const repo = createPhase4Repo();
  try {
    sealAndCheckRepo(repo);
    const objectsBefore = listGitObjectFiles(repo);

    const guardSnap = deriveTrustState({ repositoryRoot: repo, mode: 'guard' });
    const statusSnap = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(guardSnap.trust.mechanical.usedExpensiveTree, false);
    assert.equal(statusSnap.trust.mechanical.usedExpensiveTree, false);
    assert.equal(guardSnap.state, 'READY_TO_COMMIT');
    assert.equal(statusSnap.state, 'READY_TO_COMMIT');
    assert.equal(statusSnap.trust.overall, 'VERIFIED');
    assert.equal(statusSnap.trust.attestations.contractSeal, 'ATTESTED');
    assert.equal(statusSnap.trust.attestations.reviewS4_1, 'ATTESTED');
    assert.deepEqual(listGitObjectFiles(repo), objectsBefore, 'guard/status nunca devem gravar em .git/objects');

    const statusJson = JSON.parse(runAegisCli(repo, ['status']).stdout);
    const guardJson = JSON.parse(runAegisCli(repo, ['guard-path', 'src/calc.mjs', '--json']).stdout);
    const dryJson = JSON.parse(runAegisCli(repo, ['verify-contract', '--dry-run', '--json']).stdout);
    const reportJson = JSON.parse(runAegisCli(repo, ['report', '--json']).stdout);

    assert.equal(statusJson.state, guardJson.state);
    assert.equal(statusJson.state, dryJson.state);
    assert.equal(statusJson.trust.overall, reportJson.trust.overall);
    assert.equal(reportJson.trust.mechanical.usedExpensiveTree, true);
    assert.deepEqual(listGitObjectFiles(repo), objectsBefore);

    // Drift pós-check: edição de código deve convergir para IMPLEMENTING/STALE em todas as superfícies sem gravar em .git/objects.
    writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b) + 0;\n}\n');
    const guardDrift = deriveTrustState({ repositoryRoot: repo, mode: 'guard' });
    const statusDrift = JSON.parse(runAegisCli(repo, ['status']).stdout);
    const guardCliDrift = JSON.parse(runAegisCli(repo, ['guard-path', 'src/calc.mjs', '--json']).stdout);
    const dryCliDrift = JSON.parse(runAegisCli(repo, ['verify-contract', '--dry-run', '--json']).stdout);
    const reportDrift = JSON.parse(runAegisCli(repo, ['report', '--json']).stdout);

    assert.equal(guardDrift.trust.mechanical.usedExpensiveTree, false);
    assert.equal(guardDrift.trust.mechanical.check, 'STALE');
    assert.equal(statusDrift.state, 'IMPLEMENTING');
    assert.equal(guardCliDrift.state, 'IMPLEMENTING');
    assert.equal(dryCliDrift.state, 'IMPLEMENTING');
    assert.equal(guardCliDrift.nextAction.kind, 'run_check');
    assert.equal(dryCliDrift.nextAction.kind, 'run_check');
    assert.equal(statusDrift.trust.overall, 'STALE');
    assert.equal(reportDrift.trust.overall, 'STALE');
    assert.deepEqual(listGitObjectFiles(repo), objectsBefore);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: envelope HATEOAS e árvore --explain nos estados do ciclo de vida', () => {
  const repo = createPhase4Repo();
  try {
    const idle = JSON.parse(runAegisCli(repo, ['status']).stdout);
    assert.equal(idle.state, 'IDLE');
    assert.deepEqual(idle.allowedWrites, ['.harness/runtime/contract.md']);
    assert.equal(idle.nextAction.kind, 'generate_brief');

    assert.equal(runAegisCli(repo, ['brief', 'ajustar add']).status, 0);
    const briefReady = JSON.parse(runAegisCli(repo, ['status']).stdout);
    assert.equal(briefReady.state, 'BRIEF_READY');
    assert.equal(briefReady.nextAction.kind, 'write_contract');

    writeFileDeep(repo, '.harness/runtime/contract.md', '## Escopo\n- incompleto\n');
    const draft = JSON.parse(runAegisCli(repo, ['verify-contract', '--dry-run', '--json']).stdout);
    assert.equal(draft.ok, false);
    assert.equal(draft.state, 'CONTRACT_DRAFT');
    assert.equal(draft.nextAction.kind, 'fix_contract');

    writeFileDeep(repo, '.harness/runtime/contract.md', validContractText());
    assert.equal(runAegisCli(repo, ['record-review', 'PASS']).status, 0);
    const sealReq = JSON.parse(runAegisCli(repo, ['guard-path', 'src/calc.mjs', '--json']).stdout);
    assert.equal(sealReq.allowed, false);
    assert.equal(sealReq.state, 'SEAL_REQUIRED');
    assert.equal(sealReq.nextAction.kind, 'human_seal');
    assert.deepEqual(sealReq.allowedWrites, ['.harness/runtime/contract.md']);

    assert.equal(runAegisCli(repo, ['verify-contract']).status, 0);
    const impl = JSON.parse(runAegisCli(repo, ['status']).stdout);
    assert.equal(impl.state, 'IMPLEMENTING');
    assert.equal(impl.nextAction.kind, 'run_check');
    assert.ok(impl.allowedWrites.includes('src/calc.mjs'));

    const statusExplain = runAegisCli(repo, ['status', '--explain']);
    assert.equal(statusExplain.status, 0, statusExplain.stderr);
    assert.ok(statusExplain.stdout.includes('[AEGIS][EXPLAIN]'));
    assert.ok(statusExplain.stdout.includes('[MECHANICAL] check: UNVERIFIED'));
    assert.ok(statusExplain.stdout.includes('[ATTESTATION] contractSeal: ATTESTED'));

    const reportExplain = runAegisCli(repo, ['report', '--explain']);
    assert.equal(reportExplain.status, 0, reportExplain.stderr);
    assert.equal(reportExplain.stdout, formatTrustExplanation(deriveTrustState({ repositoryRoot: repo, mode: 'report' })));
    assert.equal(runAegisCli(repo, ['report', '--json', '--explain']).status, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: report rotula VERIFIED vs ATTESTED, explicita Opção A e preserva --ci --receipt', () => {
  const repo = createPhase4Repo();
  const outDir = mkdtempSync(resolve(tmpdir(), 'aegis-phase4a-receipt-'));
  try {
    sealAndCheckRepo(repo);
    execFileSync('git', ['add', 'src/calc.mjs', 'src/calc.test.mjs'], { cwd: repo, encoding: 'utf8' });
    execFileSync('git', ['commit', '-q', '-m', 'feat: refine add'], { cwd: repo, encoding: 'utf8' });

    const jsonRes = runAegisCli(repo, ['report', '--json']);
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const reportObj = JSON.parse(jsonRes.stdout);
    assert.equal(reportObj.schema, 'aegis.report.v1');
    assert.equal(reportObj.trust.overall, 'VERIFIED');
    assert.equal(reportObj.trust.authorityScope, AUTHORITY_SCOPE_LOCAL);
    assert.equal(reportObj.trust.mechanical.check, 'VERIFIED');
    assert.equal(reportObj.trust.mechanical.treeMatchesHead, true);
    assert.equal(reportObj.trust.attestations.contractSeal, 'ATTESTED');
    assert.equal(reportObj.trust.attestations.reviewS4_1, 'ATTESTED');

    const summary = formatCheckReportSummary(reportObj);
    assert.ok(summary.includes('LOCAL_NON_DRIFT') && summary.includes('mecânico(check)=VERIFIED') && summary.includes('selo=ATTESTED'), summary);

    const md = formatCheckReportMarkdown(reportObj);
    assert.ok(md.includes('Prova mecânica (check) | `VERIFIED`'), md);
    assert.ok(md.includes('selo: `ATTESTED`') && md.includes('S4.1: `ATTESTED`'), md);
    assert.ok(md.includes('Opção A') && md.includes('LOCAL_NON_DRIFT'), md);

    const receiptPath = resolve(outDir, 'receipt.json');
    writeFileSync(receiptPath, jsonRes.stdout);
    const ciRes = runAegisCli(repo, ['check', '--ci', '--base', 'base-ref', '--receipt', receiptPath, '--json']);
    assert.equal(ciRes.status, 0, ciRes.stdout + ciRes.stderr);
    const ciJson = JSON.parse(ciRes.stdout);
    assert.equal(ciJson.ok, true);
    assert.equal(ciJson.ci.receipt.verified, true);

    const direct = buildCheckReport({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      lastCheckPath: resolve(repo, '.harness/runtime/last-check.json'),
      reviewStampPath: resolve(repo, '.harness/runtime/contract-review.json'),
    });
    assert.equal(direct.reportDigest, reportObj.reportDigest);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('AC-5: path_guard propaga CONTRACT_STAMP_VERSION_MISMATCH para selo legado v1', () => {
  const repo = createPhase4Repo();
  try {
    const contractText = validContractText();
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const verifiedPath = resolve(repo, '.harness/runtime/contract-verified.json');
    writeFileDeep(repo, '.harness/runtime/contract.md', contractText);

    const missingDecision = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: 'src/calc.mjs',
      contractPath,
      contractVerifiedPath: verifiedPath,
    });
    assert.equal(missingDecision.allowed, false);
    assert.equal(missingDecision.code, 'CONTRACT_UNSEALED');

    writeFileDeep(repo, '.harness/runtime/contract-verified.json', JSON.stringify({
      schema: 'aegis.contract_verified.v1',
      contractDigest: computeContractSemanticDigest(contractText),
      sourceRoots: ['src'],
      authorizedPaths: ['src/calc.mjs'],
    }, null, 2));

    const v1Decision = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: 'src/calc.mjs',
      contractPath,
      contractVerifiedPath: verifiedPath,
    });
    assert.equal(v1Decision.allowed, false);
    assert.equal(v1Decision.code, 'CONTRACT_STAMP_VERSION_MISMATCH');
    assert.ok(v1Decision.fixHint.includes('re-selar'), v1Decision.fixHint);

    const cliGuard = runAegisCli(repo, ['guard-path', 'src/calc.mjs', '--json']);
    assert.equal(cliGuard.status, 1);
    const cliPayload = JSON.parse(cliGuard.stdout);
    assert.equal(cliPayload.code, 'CONTRACT_STAMP_VERSION_MISMATCH');
    assert.deepEqual(cliPayload.allowedWrites, ['.harness/runtime/contract.md']);
    const env = buildActionEnvelope(deriveTrustState({ repositoryRoot: repo, mode: 'guard' }));
    assert.equal(cliPayload.state, env.state);

    writeFileDeep(repo, '.harness/runtime/contract-verified.json', '{not-json\n');
    const corruptDecision = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: 'src/calc.mjs',
      contractPath,
      contractVerifiedPath: verifiedPath,
    });
    assert.equal(corruptDecision.allowed, false);
    assert.notEqual(corruptDecision.code, 'CONTRACT_STAMP_VERSION_MISMATCH');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
