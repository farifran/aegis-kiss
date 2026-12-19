import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { buildCheckReport, formatCheckReportMarkdown, formatCheckReportSummary } from '../../../lib/check_report.mjs';
import { parseRecordReviewArgs } from '../../../lib/cli_args.mjs';
import { computeContractSemanticDigest, validateReviewStamp } from '../../../lib/contract_verifier.mjs';
import { validateDiffReviewStamp } from '../../../lib/diff_review.mjs';
import { evaluatePostCheckDiffReviewGate } from '../../../lib/hook_runtime.mjs';
import {
  evaluateHumanSealTtyGate,
  executeVerifyContract,
  formatHumanSealSummary,
  parseHumanSealConfirmation,
} from '../../../lib/human_seal.mjs';
import { evaluateGuardPath } from '../../../lib/path_guard.mjs';
import { writeInitArtifacts } from '../../../lib/project_onboarding.mjs';
import { buildContractSealFlow, DIFF_REVIEW_STAMP_SCHEMA } from '../../../lib/protocol_manifest.mjs';
import {
  AUTHORITY_SCOPE_LOCAL,
  buildActionEnvelope,
  deriveOverallTrust,
  deriveTrustState,
  formatTrustExplanation,
} from '../../../lib/trust_state.mjs';
import { observeWorkspace, resolveRuntimePaths } from '../../../lib/workspace_observer.mjs';
import { humanEnvFor, initGitRepo, rootDir, runAegisCli, sealContractInTest } from '../_helpers.mjs';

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

test('AC-2: fronteira de custo barato em guard/status e consistência entre superfícies', async () => {
  const repo = createPhase4Repo();
  try {
    await sealAndCheckRepo(repo);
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

test('AC-3: envelope HATEOAS e árvore --explain nos estados do ciclo de vida', async () => {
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

    assert.equal((await sealContractInTest(repo)).status, 0);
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

test('AC-4: report rotula VERIFIED vs ATTESTED, explicita Opção A e preserva --ci --receipt', async () => {
  const repo = createPhase4Repo();
  const outDir = mkdtempSync(resolve(tmpdir(), 'aegis-phase4a-receipt-'));
  try {
    await sealAndCheckRepo(repo);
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

const SAMPLE_REVIEW_DIGEST = 'a'.repeat(64);

function createHighRiskPhase4Repo() {
  const repo = createPhase4Repo();
  writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    lintCommand: null,
    typecheckCommand: null,
    independentReviewerId: 'sec-reviewer',
  }, null, 2));
  execFileSync('git', ['add', '.harness/config/project.json'], { cwd: repo, encoding: 'utf8' });
  execFileSync('git', ['commit', '-q', '-m', 'configure reviewer'], { cwd: repo, encoding: 'utf8' });
  return repo;
}

function highRiskContractText() {
  return validContractText().replace('- Risco: normal', '- Risco: alto');
}

async function sealAndCheckHighRiskRepo(repo) {
  assert.equal(runAegisCli(repo, ['brief', 'ajustar add em src/calc.mjs']).status, 0);
  writeFileDeep(repo, '.harness/runtime/contract.md', highRiskContractText());
  const s41 = runAegisCli(repo, ['record-review', 'PASS', '--reviewer', 'sec-reviewer', '--review-digest', SAMPLE_REVIEW_DIGEST]);
  assert.equal(s41.status, 0, s41.stdout + s41.stderr);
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

test('4B.1 AC-1: parseRecordReviewArgs suporta --stage S4.1|S4.2 e --json', () => {
  assert.deepEqual(parseRecordReviewArgs(['PASS']), {
    verdict: 'PASS',
    reviewerId: null,
    reviewDigest: null,
    stage: 'S4.1',
    emitJson: false,
  });
  assert.deepEqual(parseRecordReviewArgs(['PASS', '--stage', 'S4.2', '--reviewer', 'sec-reviewer', '--review-digest', SAMPLE_REVIEW_DIGEST, '--json']), {
    verdict: 'PASS',
    reviewerId: 'sec-reviewer',
    reviewDigest: SAMPLE_REVIEW_DIGEST,
    stage: 'S4.2',
    emitJson: true,
  });
  assert.throws(() => parseRecordReviewArgs(['PASS', '--stage']), /missing_argument_for:--stage/u);
  assert.throws(() => parseRecordReviewArgs(['PASS', '--stage', 'S4.3']), /invalid_review_stage:S4\.3/u);
  assert.throws(() => parseRecordReviewArgs(['PASS', '--unknown']), /unknown_flag:--unknown/u);
});

test('4B.1 AC-2: record-review --stage S4.2 vincula diff-review.json ao treeSha verificado', async () => {
  const repo = createHighRiskPhase4Repo();
  try {
    assert.equal(runAegisCli(repo, ['brief', 'ajustar add']).status, 0);
    writeFileDeep(repo, '.harness/runtime/contract.md', highRiskContractText());
    assert.equal(runAegisCli(repo, ['record-review', 'PASS', '--reviewer', 'sec-reviewer', '--review-digest', SAMPLE_REVIEW_DIGEST]).status, 0);
    assert.equal((await sealContractInTest(repo)).status, 0);

    const beforeCheck = runAegisCli(repo, ['record-review', '--stage', 'S4.2', 'PASS', '--reviewer', 'sec-reviewer', '--review-digest', SAMPLE_REVIEW_DIGEST, '--json']);
    assert.equal(beforeCheck.status, 1);
    assert.equal(JSON.parse(beforeCheck.stdout).code, 'DIFF_REVIEW_STALE');

    writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    writeFileDeep(repo, 'src/calc.test.mjs', [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from './calc.mjs';",
      "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
      "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); assert.equal(add(0, 0), 0); });",
    ].join('\n') + '\n');
    assert.equal(runAegisCli(repo, ['check']).status, 0);

    const agentSkip = runAegisCli(repo, ['record-review', '--stage', 'S4.2', 'SKIP', '--json'], { ...humanEnvFor(repo), ANTIGRAVITY_AGENT: '1' });
    assert.equal(agentSkip.status, 1);
    assert.equal(JSON.parse(agentSkip.stdout).code, 'DIFF_REVIEW_INVALID');

    const missingRev = runAegisCli(repo, ['record-review', '--stage', 'S4.2', 'PASS', '--json']);
    assert.equal(missingRev.status, 1);
    assert.equal(JSON.parse(missingRev.stdout).code, 'DIFF_REVIEW_INVALID');

    const okRes = runAegisCli(repo, ['record-review', '--stage', 'S4.2', 'PASS', '--reviewer', 'sec-reviewer', '--review-digest', SAMPLE_REVIEW_DIGEST, '--json']);
    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
    const payload = JSON.parse(okRes.stdout);
    const lastCheck = JSON.parse(readFileSync(resolve(repo, '.harness/runtime/last-check.json'), 'utf8'));
    const diffStamp = JSON.parse(readFileSync(resolve(repo, '.harness/runtime/diff-review.json'), 'utf8'));
    assert.equal(payload.ok, true);
    assert.equal(payload.stage, 'S4.2');
    assert.equal(payload.state, 'READY_TO_COMMIT');
    assert.ok(Array.isArray(payload.allowedWrites) && payload.allowedWrites.includes('src/calc.mjs'));
    assert.equal(payload.nextAction?.kind, 'verify_staged');
    assert.equal(diffStamp.schema, DIFF_REVIEW_STAMP_SCHEMA);
    assert.equal(diffStamp.treeSha, lastCheck.treeSha);
    assert.equal(diffStamp.contractSemanticDigest, computeContractSemanticDigest(highRiskContractText()));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  const normalRepo = createPhase4Repo();
  try {
    await sealAndCheckRepo(normalRepo);
    const badDigest = runAegisCli(normalRepo, ['record-review', '--stage', 'S4.2', 'PASS', '--review-digest', 'abc', '--json']);
    assert.equal(badDigest.status, 1);
    assert.equal(JSON.parse(badDigest.stdout).code, 'DIFF_REVIEW_INVALID');
    const badReviewer = runAegisCli(normalRepo, ['record-review', '--stage', 'S4.2', 'PASS', '--reviewer', '   ', '--json']);
    assert.equal(badReviewer.status, 1);
    assert.equal(JSON.parse(badReviewer.stdout).code, 'DIFF_REVIEW_INVALID');
    const falseEnvSkip = runAegisCli(normalRepo, ['record-review', '--stage', 'S4.2', 'SKIP', '--json'], { ...humanEnvFor(normalRepo), ANTIGRAVITY_AGENT: 'false' });
    assert.equal(falseEnvSkip.status, 0, falseEnvSkip.stdout + falseEnvSkip.stderr);
  } finally {
    rmSync(normalRepo, { recursive: true, force: true });
  }
});

test('4B.1 AC-3: evaluatePostCheckDiffReviewGate e validateDiffReviewStamp invalidam em drift e corrupção', async () => {
  const highRepo = createHighRiskPhase4Repo();
  const normalRepo = createPhase4Repo();
  const extDir = mkdtempSync(resolve(tmpdir(), 'aegis-phase4b1-ext-'));
  try {
    await sealAndCheckRepo(normalRepo);
    const normalGate = evaluatePostCheckDiffReviewGate({
      repositoryRoot: normalRepo,
      contractPath: resolve(normalRepo, '.harness/runtime/contract.md'),
    });
    assert.equal(normalGate.ok, true);

    await sealAndCheckHighRiskRepo(highRepo);
    const contractPath = resolve(highRepo, '.harness/runtime/contract.md');
    const missingGate = evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath });
    assert.equal(missingGate.ok, false);
    assert.equal(missingGate.code, 'DIFF_REVIEW_REQUIRED');

    const rec = runAegisCli(highRepo, ['record-review', '--stage', 'S4.2', 'PASS', '--reviewer', 'sec-reviewer', '--review-digest', SAMPLE_REVIEW_DIGEST]);
    assert.equal(rec.status, 0, rec.stderr);
    assert.equal(evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath }).ok, true);

    // Drift de contrato (digest divergente) invalida S4.2 antes mesmo de editar código
    writeFileDeep(highRepo, '.harness/runtime/contract.md', highRiskContractText().replace('- Ajustar add em src/calc.mjs.', '- Ajustar add com validação extra em src/calc.mjs.'));
    assert.equal(evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath }).code, 'DIFF_REVIEW_STALE');
    writeFileDeep(highRepo, '.harness/runtime/contract.md', highRiskContractText());
    assert.equal(evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath }).ok, true);

    writeFileDeep(highRepo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b) + 0;\n}\n');
    const driftBeforeCheck = evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath });
    assert.equal(driftBeforeCheck.ok, false);
    assert.equal(driftBeforeCheck.code, 'DIFF_REVIEW_STALE');

    assert.equal(runAegisCli(highRepo, ['check']).status, 0);
    const driftAfterCheck = evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath });
    assert.equal(driftAfterCheck.ok, false);
    assert.equal(driftAfterCheck.code, 'DIFF_REVIEW_STALE');

    writeFileDeep(highRepo, '.harness/runtime/diff-review.json', '{bad json\n');
    assert.equal(evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath }).code, 'DIFF_REVIEW_INVALID');

    const extStamp = resolve(extDir, 'ext.json');
    writeFileSync(extStamp, '{}\n');
    rmSync(resolve(highRepo, '.harness/runtime/diff-review.json'), { force: true });
    symlinkSync(extStamp, resolve(highRepo, '.harness/runtime/diff-review.json'));
    assert.equal(validateDiffReviewStamp({ repositoryRoot: highRepo, contractPath }).code, 'DIFF_REVIEW_INVALID');
  } finally {
    rmSync(highRepo, { recursive: true, force: true });
    rmSync(normalRepo, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test('4B.1 AC-4: deriveTrustState e deriveOverallTrust integram reviewS4_2 sem varredura cara', async () => {
  assert.equal(deriveOverallTrust({
    mechanical: { check: 'VERIFIED' },
    attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' },
    risk: 'high',
  }).overall, 'UNVERIFIED');
  assert.equal(deriveOverallTrust({
    mechanical: { check: 'VERIFIED' },
    attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: 'NOT_REQUIRED' },
    risk: null,
  }).overall, 'UNVERIFIED');
  assert.equal(deriveOverallTrust({
    mechanical: { check: 'VERIFIED' },
    attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: null },
    risk: 'high',
  }).overall, 'UNVERIFIED');
  assert.equal(deriveOverallTrust({
    mechanical: { check: 'VERIFIED' },
    attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED' },
    risk: 'high',
  }).overall, 'UNVERIFIED');
  assert.equal(deriveOverallTrust({
    mechanical: { check: 'VERIFIED' },
    attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: 'ATTESTED' },
    risk: 'high',
  }).overall, 'VERIFIED');
  assert.equal(deriveOverallTrust({
    mechanical: { check: 'VERIFIED' },
    attestations: { contractSeal: 'ATTESTED', reviewS4_1: 'ATTESTED', reviewS4_2: 'VERIFIED' },
    risk: 'high',
  }).overall, 'INVALID');

  const repo = createHighRiskPhase4Repo();
  try {
    await sealAndCheckHighRiskRepo(repo);
    const objectsBefore = listGitObjectFiles(repo);

    const beforeGuard = deriveTrustState({ repositoryRoot: repo, mode: 'guard' });
    const beforeStatus = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(beforeGuard.state, 'DIFF_REVIEW_REQUIRED');
    assert.equal(beforeStatus.state, 'DIFF_REVIEW_REQUIRED');
    assert.equal(beforeStatus.nextAction.kind, 'record_diff_review');
    assert.equal(beforeStatus.trust.attestations.reviewS4_2, 'UNVERIFIED');
    assert.equal(beforeStatus.trust.overall, 'UNVERIFIED');
    assert.equal(beforeGuard.trust.mechanical.usedExpensiveTree, false);
    assert.equal(beforeStatus.trust.mechanical.usedExpensiveTree, false);

    assert.equal(runAegisCli(repo, ['record-review', '--stage', 'S4.2', 'PASS', '--reviewer', 'sec-reviewer', '--review-digest', SAMPLE_REVIEW_DIGEST]).status, 0);
    const afterStatus = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    const afterReport = deriveTrustState({ repositoryRoot: repo, mode: 'report' });
    assert.equal(afterStatus.state, 'READY_TO_COMMIT');
    assert.equal(afterStatus.trust.attestations.reviewS4_2, 'ATTESTED');
    assert.equal(afterStatus.trust.overall, 'VERIFIED');
    assert.equal(afterReport.trust.attestations.reviewS4_2, 'ATTESTED');
    assert.equal(afterReport.trust.overall, 'VERIFIED');
    assert.deepEqual(listGitObjectFiles(repo), objectsBefore);

    writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b) + 0;\n}\n');
    const afterDrift = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(afterDrift.state, 'IMPLEMENTING');
    assert.equal(afterDrift.trust.attestations.reviewS4_2, 'STALE');
    assert.equal(afterDrift.trust.overall, 'STALE');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('4B.2 AC-1: risco normal sela sem contract-review.json e projeta reviewS4_1 NOT_REQUIRED', async () => {
  const repo = createPhase4Repo();
  try {
    assert.equal(runAegisCli(repo, ['brief', 'ajustar add']).status, 0);
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeFileDeep(repo, '.harness/runtime/contract.md', validContractText());

    const reviewCheck = validateReviewStamp({ repositoryRoot: repo, contractPath });
    assert.equal(reviewCheck.ok, true);
    assert.equal(reviewCheck.required, false);
    assert.equal(reviewCheck.status, 'NOT_REQUIRED');

    const preSeal = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(preSeal.state, 'SEAL_REQUIRED');
    assert.equal(preSeal.nextAction.kind, 'human_seal');
    assert.equal(preSeal.trust.attestations.reviewS4_1, 'NOT_REQUIRED');
    const s41Row = preSeal.trust.derivation.find((row) => row.component === 'reviewS4_1');
    assert.equal(s41Row?.required, false);

    const guardJson = JSON.parse(runAegisCli(repo, ['guard-path', 'src/calc.mjs', '--json']).stdout);
    assert.equal(guardJson.state, 'SEAL_REQUIRED');
    assert.equal(guardJson.nextAction.kind, 'human_seal');

    const sealRes = await sealContractInTest(repo);
    assert.equal(sealRes.status, 0, sealRes.stderr);

    writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    writeFileDeep(repo, 'src/calc.test.mjs', [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from './calc.mjs';",
      "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
      "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); assert.equal(add(0, 0), 0); });",
    ].join('\n') + '\n');
    const checkRes = runAegisCli(repo, ['check']);
    assert.equal(checkRes.status, 0, checkRes.stderr);

    const afterCheck = deriveTrustState({ repositoryRoot: repo, mode: 'status' });
    assert.equal(afterCheck.state, 'READY_TO_COMMIT');
    assert.equal(afterCheck.trust.overall, 'VERIFIED');
    assert.equal(afterCheck.trust.attestations.reviewS4_1, 'NOT_REQUIRED');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function assertNormalReviewFailClosed(repo, extDir) {
  const contractPath = resolve(repo, '.harness/runtime/contract.md');
  const reviewPath = resolve(repo, '.harness/runtime/contract-review.json');
  const verifiedPath = resolve(repo, '.harness/runtime/contract-verified.json');

  writeFileSync(verifiedPath, 'sentinel\n');
  writeFileSync(reviewPath, '{corrupt json\n');
  assert.equal(validateReviewStamp({ repositoryRoot: repo, contractPath }).ok, false);
  assert.equal(deriveTrustState({ repositoryRoot: repo, mode: 'status' }).trust.overall, 'INVALID');
  assert.equal(runAegisCli(repo, ['verify-contract']).status, 1);

  const extFile = resolve(extDir, 'ext-review.json');
  writeFileSync(extFile, '{}\n');
  rmSync(reviewPath, { force: true });
  symlinkSync(extFile, reviewPath);
  assert.equal(validateReviewStamp({ repositoryRoot: repo, contractPath }).ok, false);
  rmSync(reviewPath, { force: true });

  const digest = computeContractSemanticDigest(validContractText());
  writeFileSync(reviewPath, JSON.stringify({ schema: 'aegis.contract_review_stamp.v1', verdict: 'PASS', contractDigest: digest }));
  assert.equal(validateReviewStamp({ repositoryRoot: repo, contractPath }).code, 'CONTRACT_STAMP_VERSION_MISMATCH');
  assert.equal(deriveTrustState({ repositoryRoot: repo, mode: 'status' }).trust.overall, 'INVALID');

  writeFileSync(reviewPath, JSON.stringify({ schema: 'aegis.contract_review_stamp.v2', verdict: 'PASS', contractSemanticDigest: '0'.repeat(64), contractDigest: '0'.repeat(64) }));
  assert.equal(validateReviewStamp({ repositoryRoot: repo, contractPath }).status, 'STALE');
  assert.equal(deriveTrustState({ repositoryRoot: repo, mode: 'status' }).trust.overall, 'STALE');
}

test('4B.2 AC-2: carimbo S4.1 inválido/v1/defasado falha fechado em normal e risco alto segue estrito', () => {
  const normalRepo = createPhase4Repo();
  const highRepo = createHighRiskPhase4Repo();
  const extDir = mkdtempSync(resolve(tmpdir(), 'aegis-phase4b2-ext-'));
  try {
    assert.equal(runAegisCli(normalRepo, ['brief', 'ajustar add']).status, 0);
    writeFileDeep(normalRepo, '.harness/runtime/contract.md', validContractText());
    assertNormalReviewFailClosed(normalRepo, extDir);

    assert.equal(runAegisCli(highRepo, ['brief', 'ajustar add']).status, 0);
    writeFileDeep(highRepo, '.harness/runtime/contract.md', highRiskContractText());
    const highState = deriveTrustState({ repositoryRoot: highRepo, mode: 'status' });
    assert.equal(highState.state, 'REVIEW_REQUIRED');
    assert.equal(highState.trust.derivation.find((row) => row.component === 'reviewS4_1')?.required, true);
    const highSeal = runAegisCli(highRepo, ['verify-contract', '--json']);
    assert.equal(highSeal.status, 1);
    const highJson = JSON.parse(highSeal.stdout);
    assert.equal(highJson.code, 'CONTRACT_REVIEW_REQUIRED');
    assert.equal(highJson.errors.join(' ').includes('record-review SKIP'), false);
  } finally {
    rmSync(normalRepo, { recursive: true, force: true });
    rmSync(highRepo, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test('4B.2 AC-3: buildContractSealFlow, brief e agentsBlock removem && record-review PASS em risco normal', async () => {
  const repo = createPhase4Repo();
  try {
    for (const opts of [{}, { reseal: true }, { markdown: true }]) {
      const flow = buildContractSealFlow(opts);
      assert.equal(flow.includes('--dry-run &&'), false, flow);
      assert.equal(flow.includes('--dry-run` &&'), false, flow);
      assert.ok(flow.includes('normal: auto-revisão; alto: reviewer independente +'), flow);
      assert.ok(flow.includes('record-review PASS'), flow);
      assert.ok(flow.indexOf('revisão proporcional') < flow.indexOf('--dry-run'), flow);
      assert.ok(flow.indexOf('--dry-run') < flow.indexOf(opts.reseal ? 're-selar' : 'selar'), flow);
    }

    const briefMd = renderBriefMarkdown(buildDemandBrief({
      repositoryRoot: repo,
      intent: 'ajustar add',
      workspaceObservation: observeWorkspace(repo),
    }));
    assert.equal(briefMd.includes('--dry-run` &&'), false);
    assert.ok(briefMd.includes('normal: auto-revisão; alto: reviewer independente +'));

    const guard = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: 'src/calc.mjs',
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      contractVerifiedPath: resolve(repo, '.harness/runtime/contract-verified.json'),
    });
    assert.equal(guard.fixHint.includes('--dry-run &&'), false);

    await writeInitArtifacts(repo, { projectRoot: null, sourceRoots: ['src'], architectureMarkdown: '# Arch\n', selectedIde: 'none' }, { yes: true, force: true });
    const agentsText = readFileSync(resolve(repo, 'AGENTS.md'), 'utf8');
    assert.equal(agentsText.includes('--dry-run &&'), false, agentsText);
    assert.ok(agentsText.includes('normal: auto-revisão; alto: reviewer independente + `record-review PASS`'), agentsText);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('4B.2 AC-4: gate S4.2 emite fixHint contextual ao risco e respeita effectiveRisk', async () => {
  const normalRepo = createPhase4Repo();
  const highRepo = createHighRiskPhase4Repo();
  try {
    await sealAndCheckRepo(normalRepo);
    const normalContract = resolve(normalRepo, '.harness/runtime/contract.md');
    writeFileDeep(normalRepo, '.harness/runtime/diff-review.json', '{bad json\n');
    const normalInvalid = evaluatePostCheckDiffReviewGate({ repositoryRoot: normalRepo, contractPath: normalContract, effectiveRisk: 'normal' });
    assert.equal(normalInvalid.ok, false);
    assert.equal(normalInvalid.code, 'DIFF_REVIEW_INVALID');
    assert.equal(normalInvalid.fixHint.includes('--reviewer <id>'), false, normalInvalid.fixHint);
    assert.ok(normalInvalid.fixHint.includes('record-review --stage S4.2 PASS'), normalInvalid.fixHint);

    assert.equal(runAegisCli(normalRepo, ['record-review', '--stage', 'S4.2', 'PASS']).status, 0);
    writeFileDeep(normalRepo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b) + 0;\n}\n');
    const normalStale = validateDiffReviewStamp({ repositoryRoot: normalRepo, contractPath: normalContract, effectiveRisk: 'normal' });
    assert.equal(normalStale.code, 'DIFF_REVIEW_STALE');
    assert.equal(normalStale.fixHint.includes('--reviewer <id>'), false, normalStale.fixHint);
    assert.ok(normalStale.fixHint.includes('residual'), normalStale.fixHint);

    await sealAndCheckHighRiskRepo(highRepo);
    const highContract = resolve(highRepo, '.harness/runtime/contract.md');
    const highMissing = evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath: highContract, effectiveRisk: 'high' });
    assert.equal(highMissing.ok, false);
    assert.equal(highMissing.code, 'DIFF_REVIEW_REQUIRED');
    assert.ok(highMissing.fixHint.includes('--reviewer <id> --review-digest <sha256>'), highMissing.fixHint);

    const forcedNormal = evaluatePostCheckDiffReviewGate({ repositoryRoot: highRepo, contractPath: highContract, effectiveRisk: 'normal' });
    assert.equal(forcedNormal.ok, true);
  } finally {
    rmSync(normalRepo, { recursive: true, force: true });
    rmSync(highRepo, { recursive: true, force: true });
  }
});

test('4B.3a AC-1: parseHumanSealConfirmation e evaluateHumanSealTtyGate falham fechado', () => {
  for (const okVal of ['s', 'S', 'sim', '  SIM  ', 'y', 'Y', 'yes', 'Yes\n']) {
    assert.equal(parseHumanSealConfirmation(okVal), true, `deveria aceitar ${JSON.stringify(okVal)}`);
  }
  for (const badVal of ['', ' ', '\n', 'n', 'nao', 'no', 'sim!', 'yes please', null, undefined, 1, true]) {
    assert.equal(parseHumanSealConfirmation(badVal), false, `deveria rejeitar ${JSON.stringify(badVal)}`);
  }

  const agentGate = evaluateHumanSealTtyGate({ env: { ANTIGRAVITY_AGENT: '1' }, stdinIsTTY: false, stdoutIsTTY: false });
  assert.equal(agentGate.ok, false);
  assert.equal(agentGate.code, 'HUMAN_SEAL_REQUIRED');

  const noStdin = evaluateHumanSealTtyGate({ env: {}, stdinIsTTY: false, stdoutIsTTY: true, stderrIsTTY: true });
  assert.equal(noStdin.ok, false);
  assert.equal(noStdin.code, 'HUMAN_SEAL_TTY_REQUIRED');

  const noStdoutText = evaluateHumanSealTtyGate({ env: {}, stdinIsTTY: true, stdoutIsTTY: false, stderrIsTTY: true, emitJson: false });
  assert.equal(noStdoutText.ok, false);
  assert.equal(noStdoutText.code, 'HUMAN_SEAL_TTY_REQUIRED');

  const noStderrJson = evaluateHumanSealTtyGate({ env: {}, stdinIsTTY: true, stdoutIsTTY: true, stderrIsTTY: false, emitJson: true });
  assert.equal(noStderrJson.ok, false);
  assert.equal(noStderrJson.code, 'HUMAN_SEAL_TTY_REQUIRED');

  const okJson = evaluateHumanSealTtyGate({ env: {}, stdinIsTTY: true, stdoutIsTTY: false, stderrIsTTY: true, emitJson: true });
  assert.equal(okJson.ok, true);
});

test('4B.3a AC-2: executeVerifyContract bloqueia sem TTY e em cancelamento [s/N] sem gravar selo', async () => {
  const repo = createPhase4Repo();
  try {
    assert.equal(runAegisCli(repo, ['brief', 'ajustar add']).status, 0);
    writeFileDeep(repo, '.harness/runtime/contract.md', validContractText());
    const verifiedPath = resolve(repo, '.harness/runtime/contract-verified.json');

    const noTtyText = await sealContractInTest(repo, { stdinIsTTY: false, stdoutIsTTY: false });
    assert.equal(noTtyText.status, 1);
    assert.ok(noTtyText.stderr.includes('HUMAN_SEAL_TTY_REQUIRED'), noTtyText.stderr);
    assert.equal(existsSync(verifiedPath), false);

    const noTtyJson = await sealContractInTest(repo, { args: ['--json'], stdinIsTTY: false, stderrIsTTY: false });
    assert.equal(noTtyJson.status, 1);
    const noTtyPayload = JSON.parse(noTtyJson.stdout);
    assert.equal(noTtyPayload.code, 'HUMAN_SEAL_TTY_REQUIRED');
    assert.equal(noTtyPayload.state, 'SEAL_REQUIRED');
    assert.equal(existsSync(verifiedPath), false);

    for (const answer of ['', 'n', 'nao']) {
      const cancelled = await sealContractInTest(repo, { args: ['--json'], answer, stdoutIsTTY: false, stderrIsTTY: true });
      assert.equal(cancelled.status, 1);
      const payload = JSON.parse(cancelled.stdout);
      assert.equal(payload.code, 'HUMAN_SEAL_CANCELLED');
      assert.ok(cancelled.stderr.includes('[AEGIS][SEAL]'), cancelled.stderr);
      assert.equal(existsSync(verifiedPath), false);
    }

    const readErr = await sealContractInTest(repo, {
      readConfirmation: async () => { throw new Error('eof'); },
    });
    assert.equal(readErr.status, 1);
    assert.ok(readErr.stderr.includes('HUMAN_SEAL_CANCELLED'), readErr.stderr);
    assert.equal(existsSync(verifiedPath), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('4B.3a AC-3: executeVerifyContract aprova --dry-run sem TTY, reporta erro antes de TTY e sela após confirmar', async () => {
  const repo = createPhase4Repo();
  try {
    assert.equal(runAegisCli(repo, ['brief', 'ajustar add']).status, 0);
    const verifiedPath = resolve(repo, '.harness/runtime/contract-verified.json');

    writeFileDeep(repo, '.harness/runtime/contract.md', '## Escopo\n- incompleto\n');
    const invalidNoTty = await sealContractInTest(repo, { args: ['--json'], stdinIsTTY: false, stderrIsTTY: false });
    assert.equal(invalidNoTty.status, 1);
    assert.notEqual(JSON.parse(invalidNoTty.stdout).code, 'HUMAN_SEAL_TTY_REQUIRED');

    writeFileDeep(repo, '.harness/runtime/contract.md', validContractText());
    const dryNoTty = await sealContractInTest(repo, { args: ['--dry-run', '--json'], stdinIsTTY: false, stderrIsTTY: false });
    assert.equal(dryNoTty.status, 0, dryNoTty.stderr);
    assert.equal(JSON.parse(dryNoTty.stdout).ok, true);
    assert.equal(existsSync(verifiedPath), false);

    const summary = formatHumanSealSummary({ contractText: validContractText(), authorizedPaths: ['src/calc.mjs'], scenarioCount: 2, risk: 'normal' });
    assert.ok(summary.includes('Risco: normal') && summary.includes('src/calc.mjs'));

    const sealedJson = await sealContractInTest(repo, { args: ['--json'], answer: 'sim', stdoutIsTTY: false, stderrIsTTY: true });
    assert.equal(sealedJson.status, 0, sealedJson.stderr);
    const sealedPayload = JSON.parse(sealedJson.stdout);
    assert.equal(sealedPayload.ok, true);
    assert.equal(sealedPayload.state, 'IMPLEMENTING');
    assert.ok(sealedJson.stderr.includes('[AEGIS][SEAL]'), sealedJson.stderr);
    assert.equal(existsSync(verifiedPath), true);

    const directExit = await executeVerifyContract({
      paths: resolveRuntimePaths(repo),
      args: ['--dry-run'],
      env: humanEnvFor(repo),
      stdinIsTTY: false,
      stdoutIsTTY: false,
      writeStdout: () => {},
      writeStderr: () => {},
    });
    assert.equal(directExit, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('4B.3b AC-1: subprocesso CLI real sem TTY falha fechado com HUMAN_SEAL_TTY_REQUIRED sem gravar selo', () => {
  const repo = createPhase4Repo();
  try {
    assert.equal(runAegisCli(repo, ['brief', 'ajustar add']).status, 0);
    writeFileDeep(repo, '.harness/runtime/contract.md', validContractText());
    const verifiedPath = resolve(repo, '.harness/runtime/contract-verified.json');

    const textRes = runAegisCli(repo, ['verify-contract']);
    assert.equal(textRes.status, 1, textRes.stdout);
    assert.ok(textRes.stderr.includes('HUMAN_SEAL_TTY_REQUIRED'), textRes.stderr);
    assert.ok(textRes.stderr.includes('terminal interativo'), textRes.stderr);
    assert.equal(existsSync(verifiedPath), false);

    const jsonRes = runAegisCli(repo, ['verify-contract', '--json']);
    assert.equal(jsonRes.status, 1, jsonRes.stderr);
    const payload = JSON.parse(jsonRes.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'HUMAN_SEAL_TTY_REQUIRED');
    assert.equal(payload.state, 'SEAL_REQUIRED');
    assert.ok(typeof payload.fixHint === 'string' && payload.fixHint.length > 0);
    assert.equal(existsSync(verifiedPath), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('4B.3b AC-2: precedência dos portões e caminhos sem TTY via subprocesso CLI real', () => {
  const normalRepo = createPhase4Repo();
  const highRepo = createHighRiskPhase4Repo();
  try {
    assert.equal(runAegisCli(normalRepo, ['brief', 'ajustar add']).status, 0);
    const verifiedPath = resolve(normalRepo, '.harness/runtime/contract-verified.json');

    writeFileDeep(normalRepo, '.harness/runtime/contract.md', validContractText());
    const agentRes = runAegisCli(normalRepo, ['verify-contract', '--json'], { ...humanEnvFor(normalRepo), ANTIGRAVITY_AGENT: '1' });
    assert.equal(agentRes.status, 1);
    assert.equal(JSON.parse(agentRes.stdout).code, 'HUMAN_SEAL_REQUIRED');

    const dryRes = runAegisCli(normalRepo, ['verify-contract', '--dry-run', '--json']);
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.equal(JSON.parse(dryRes.stdout).ok, true);
    assert.equal(existsSync(verifiedPath), false);

    writeFileDeep(normalRepo, '.harness/runtime/alt-contract.md', validContractText());
    const altRes = runAegisCli(normalRepo, ['verify-contract', '.harness/runtime/alt-contract.md']);
    assert.equal(altRes.status, 0, altRes.stderr);
    assert.equal(existsSync(verifiedPath), false);

    writeFileDeep(normalRepo, '.harness/runtime/contract.md', '## Escopo\n- quebrado\n');
    const badContract = runAegisCli(normalRepo, ['verify-contract', '--json']);
    assert.equal(badContract.status, 1);
    assert.notEqual(JSON.parse(badContract.stdout).code, 'HUMAN_SEAL_TTY_REQUIRED');

    assert.equal(runAegisCli(highRepo, ['brief', 'ajustar add']).status, 0);
    writeFileDeep(highRepo, '.harness/runtime/contract.md', highRiskContractText());
    const highNoReview = runAegisCli(highRepo, ['verify-contract', '--json']);
    assert.equal(highNoReview.status, 1);
    assert.equal(JSON.parse(highNoReview.stdout).code, 'CONTRACT_REVIEW_REQUIRED');
  } finally {
    rmSync(normalRepo, { recursive: true, force: true });
    rmSync(highRepo, { recursive: true, force: true });
  }
});

test('4B.3b AC-3: aegis_cli.mjs delega verify-contract a executeVerifyContract sem backdoors e abaixo de 650 linhas', () => {
  const cliSrc = readFileSync(resolve(rootDir, 'lib/aegis_cli.mjs'), 'utf8');
  assert.ok(cliSrc.includes("from './lib/human_seal.mjs'"));
  assert.ok(cliSrc.includes('executeVerifyContract('));
  assert.equal(/AEGIS_SKIP_TTY|AEGIS_ALLOW_NON_TTY|--no-tty/u.test(cliSrc), false);
  const lineCount = cliSrc.split('\n').length;
  assert.ok(lineCount < 650, `aegis_cli.mjs deve ficar abaixo de 650 linhas, obteve ${lineCount}`);
});
