import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { canonicalDigest } from '../../../lib/canonical_json.mjs';
import { validateCheckReceipt } from '../../../lib/check_report.mjs';
import { formatCheckReport } from '../../../lib/check_stamp.mjs';
import { parseCheckArgs, parseReportArgs } from '../../../lib/cli_args.mjs';
import { commitAll, git, humanEnvFor, initGitRepo, rootDir, runAegisCli, sealContractInTest, writeFileDeep } from '../_helpers.mjs';

function runAegisCliAsync(repoDir, args, env = humanEnvFor(repoDir)) {
  const cli = resolve(rootDir, 'lib/aegis_cli.mjs');
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: repoDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', rejectPromise);
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function createMinimalCiRepo({ withTests = true } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-ci-report-'));
  writeFileDeep(dir, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    lintCommand: null,
    typecheckCommand: null,
    ...(withTests ? {} : { testCommand: null }),
  }, null, 2));
  writeFileDeep(dir, 'ARCHITECTURE.md', [
    '# Architecture',
    '- LAYER-DOMAIN [hard] [forbid-import: src/domain -> src/infra]: Domínio não importa infraestrutura.',
  ].join('\n') + '\n');
  writeFileDeep(dir, 'src/domain/calc.mjs', 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileDeep(dir, 'src/infra/db.mjs', "export const dbName = 'local';\n");
  if (withTests) {
    writeFileDeep(dir, 'src/calc.test.mjs', [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from './domain/calc.mjs';",
      "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
      "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); });",
    ].join('\n') + '\n');
  }
  initGitRepo(dir, { message: 'base commit' });
  git(dir, ['branch', 'base-ref']);
  return dir;
}

function parseJsonResult(res, label) {
  assert.ok(res.stdout.trim().length > 0, `${label}: stdout JSON vazio (stderr=${res.stderr})`);
  return JSON.parse(res.stdout);
}

async function assertCiDefectCase({ content, expectedStage, expectedCode }) {
  const repo = createMinimalCiRepo({ withTests: false });
  try {
    writeFileDeep(repo, 'src/domain/calc.mjs', content);
    commitAll(repo, `defect ${expectedCode}`);
    const res = await runAegisCliAsync(repo, ['check', '--ci', '--base', 'base-ref', '--json']);
    assert.equal(res.status, 1, `Esperado exit 1 para ${expectedCode}, obtido ${res.status}`);
    const parsed = parseJsonResult(res, expectedCode);
    assert.equal(parsed.ok, false);
    const stage = parsed.results.find((step) => step.name === expectedStage);
    assert.ok(stage, `Estágio ${expectedStage} ausente em ${JSON.stringify(parsed.results)}`);
    assert.equal(stage.ok, false);
    assert.equal(stage.code, expectedCode);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test('AC-1: check --ci --base valida diff base..HEAD sem .harness/runtime/ e bloqueia defeitos reais', async () => {
  const cleanRepo = createMinimalCiRepo({ withTests: true });
  const fakeKey = `${'AKIA'}1234567890ABCDEF`;
  try {
    writeFileDeep(cleanRepo, 'src/domain/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    commitAll(cleanRepo, 'feat: clean domain change');

    const [cleanRes] = await Promise.all([
      runAegisCliAsync(cleanRepo, ['check', '--ci', '--base', 'base-ref', '--json']),
      assertCiDefectCase({
        content: '// @ts-ignore\nexport function add(a, b) {\n  return a + b;\n}\n',
        expectedStage: 'diff_guard',
        expectedCode: 'DIFF_GUARD_VIOLATION',
      }),
      assertCiDefectCase({
        content: `export const token = '${fakeKey}';\nexport function add(a, b) {\n  return a + b;\n}\n`,
        expectedStage: 'static_checks',
        expectedCode: 'STATIC_CHECK_FAILED',
      }),
      assertCiDefectCase({
        content: "import { dbName } from '../infra/db.mjs';\nexport function add(a, b) {\n  return dbName ? a + b : 0;\n}\n",
        expectedStage: 'static_checks',
        expectedCode: 'STATIC_CHECK_FAILED',
      }),
    ]);
    assert.equal(cleanRes.status, 0, `CI limpo falhou: ${cleanRes.stdout}\n${cleanRes.stderr}`);
    const cleanReport = parseJsonResult(cleanRes, 'clean CI');
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.ci.mode, 'ci');
    assert.equal(cleanReport.ci.baseRef, 'base-ref');
    assert.ok(Array.isArray(cleanReport.ci.unverified) && cleanReport.ci.unverified.length > 0);
    assert.equal(existsSync(resolve(cleanRepo, '.harness/runtime/last-check.json')), false);
    assert.equal(existsSync(resolve(cleanRepo, '.harness/runtime')), false);
  } finally {
    rmSync(cleanRepo, { recursive: true, force: true });
  }
});

test('AC-2: --warn-only e validação fail-closed de flags e --base no modo CI', async () => {
  assert.throws(() => parseCheckArgs(['--ci']), /missing_required_flag:--base/);
  assert.throws(() => parseCheckArgs(['--base', 'main']), /flag_requires_ci:--base/);
  assert.throws(() => parseCheckArgs(['--receipt', 'receipt.json']), /flag_requires_ci:--receipt/);
  assert.throws(() => parseCheckArgs(['--ci', '--base', '--evil']), /invalid_base_ref:--base/);
  assert.throws(() => parseCheckArgs(['--ci', '--base', 'main', '--skip-diff']), /incompatible_flags:--ci/);
  assert.throws(() => parseCheckArgs(['--ci', '--base', 'main', '--allow', 'src/a.mjs']), /incompatible_flags:--ci/);
  assert.deepEqual(parseCheckArgs(['--ci', '--base', 'main', '--warn-only', '--receipt', 'r.json']), {
    skipDiff: false,
    targeted: false,
    emitJson: false,
    ci: true,
    warnOnly: true,
    baseRef: 'main',
    receiptPath: 'r.json',
    allowPaths: [],
    allowOutsidePaths: [],
  });

  const repo = createMinimalCiRepo({ withTests: false });
  try {
    writeFileDeep(repo, 'src/domain/calc.mjs', '// @ts-ignore\nexport function add(a, b) {\n  return a + b;\n}\n');
    commitAll(repo, 'chore: add blind suppression');

    const [badFlag, badBase, badBaseWarn, warnRes] = await Promise.all([
      runAegisCliAsync(repo, ['check', '--ci']),
      runAegisCliAsync(repo, ['check', '--ci', '--base', 'ref-inexistente', '--json']),
      runAegisCliAsync(repo, ['check', '--ci', '--base', 'ref-inexistente', '--warn-only', '--json']),
      runAegisCliAsync(repo, ['check', '--ci', '--base', 'base-ref', '--warn-only', '--json']),
    ]);
    assert.equal(badFlag.status, 1);
    assert.equal(badBase.status, 1);
    const badBaseReport = parseJsonResult(badBase, 'bad base');
    assert.equal(badBaseReport.ok, false);
    assert.equal(badBaseReport.results[0].code, 'CI_BASE_REF_INVALID');
    assert.equal(badBaseWarn.status, 1);

    assert.equal(warnRes.status, 0, `Esperado exit 0 em --warn-only: ${warnRes.stderr}`);
    const warnReport = parseJsonResult(warnRes, 'warn-only');
    assert.equal(warnReport.ok, false);
    assert.equal(warnReport.ci.warnOnly, true);
    const diffStage = warnReport.results.find((step) => step.name === 'diff_guard');
    assert.equal(diffStage?.code, 'DIFF_GUARD_VIOLATION');
    assert.ok(diffStage.details.length > 0);
    assert.match(formatCheckReport(warnReport), /\[AEGIS\]\[CHECK\]\[CI\] WARN-ONLY/u);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

async function prepareSealedCommittedRepo(repo) {
  const briefRes = runAegisCli(repo, ['brief', 'refinar soma no modulo calc']);
  assert.equal(briefRes.status, 0, `brief falhou: ${briefRes.stderr}`);
  writeFileDeep(repo, '.harness/runtime/contract.md', [
    '# Contrato',
    '',
    '## Escopo',
    'Refinar a função add em src/domain/calc.mjs e cobrir os cenários no teste.',
    '',
    '## Arquivos',
    '- `src/domain/calc.mjs` (`L1-L3`): validar operandos finitos.',
    '- `src/calc.test.mjs` (`L1-L5`): manter cobertura dos cenários AC-1 e AC-2.',
    '',
    '## Decisões',
    '- Risco: normal',
    '',
    '## Casos de prova',
    '',
    '### AC-1: soma positivos',
    '- Dado: dois números positivos',
    '- Quando: add(2, 3) é chamado',
    '- Então: retorna 5',
    '',
    '### AC-2: soma com zero',
    '- Dado: um número positivo e zero',
    '- Quando: add(4, 0) é chamado',
    '- Então: retorna 4',
  ].join('\n') + '\n');
  assert.equal(runAegisCli(repo, ['record-review', 'PASS']).status, 0);
  const sealRes = await sealContractInTest(repo);
  assert.equal(sealRes.status, 0, `verify-contract falhou: ${sealRes.stderr}`);

  writeFileDeep(repo, 'src/domain/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
  writeFileDeep(repo, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './domain/calc.mjs';",
    "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
    "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); assert.equal(add(0, 0), 0); });",
  ].join('\n') + '\n');

  const checkRes = runAegisCli(repo, ['check']);
  assert.equal(checkRes.status, 0, `check local falhou: ${checkRes.stdout}\n${checkRes.stderr}`);
  git(repo, ['add', 'src/domain/calc.mjs', 'src/calc.test.mjs']);
  git(repo, ['commit', '-q', '-m', 'feat: refine add']);
}

test('AC-3: report --markdown gera Review Packet determinístico e check --ci --receipt valida vínculo', async () => {
  const repo = createMinimalCiRepo({ withTests: true });
  const outDir = mkdtempSync(resolve(tmpdir(), 'aegis-receipt-out-'));
  try {
    await prepareSealedCommittedRepo(repo);

    const [jsonRes1, mdRes1, mdRes2] = await Promise.all([
      runAegisCliAsync(repo, ['report', '--json']),
      runAegisCliAsync(repo, ['report', '--markdown']),
      runAegisCliAsync(repo, ['report', '--markdown']),
    ]);
    assert.equal(jsonRes1.status, 0);
    assert.equal(mdRes1.status, 0);
    assert.equal(mdRes2.status, 0);
    assert.equal(mdRes1.stdout, mdRes2.stdout);

    const reportObj = parseJsonResult(jsonRes1, 'report json');
    const md = mdRes1.stdout;
    assert.ok(md.includes('## Aegis Review Packet'));
    assert.ok(md.includes(reportObj.contract.digest));
    assert.ok(md.includes(reportObj.architectureDigest));
    assert.ok(md.includes(reportObj.reportDigest));
    assert.ok(md.includes('### Rastreabilidade AC -> Teste'));
    assert.ok(md.includes('AC-1') && md.includes('AC-2'));
    assert.ok(md.includes('PASS'));
    assert.ok(md.includes('### Limites explícitos'));

    const receiptPath = resolve(outDir, 'receipt.json');
    const badJsonPath = resolve(outDir, 'corrupt.json');
    writeFileSync(receiptPath, jsonRes1.stdout);
    writeFileSync(badJsonPath, '{not-json');

    const [ciOkRes, badJsonRes] = await Promise.all([
      runAegisCliAsync(repo, ['check', '--ci', '--base', 'base-ref', '--receipt', receiptPath, '--json']),
      runAegisCliAsync(repo, ['check', '--ci', '--base', 'base-ref', '--receipt', badJsonPath, '--json']),
    ]);
    assert.equal(ciOkRes.status, 0, `CI com recibo válido falhou: ${ciOkRes.stdout}\n${ciOkRes.stderr}`);
    const ciOk = parseJsonResult(ciOkRes, 'ci receipt ok');
    assert.equal(ciOk.ok, true);
    assert.equal(ciOk.ci.receipt.verified, true);
    assert.deepEqual(ciOk.ci.unverified, ['local_human_seal_authority']);

    assert.equal(badJsonRes.status, 1);
    const badJsonReport = parseJsonResult(badJsonRes, 'corrupt receipt');
    assert.equal(badJsonReport.results.find((step) => step.name === 'ci_receipt')?.code, 'CI_RECEIPT_INVALID');

    const archMismatch = validateCheckReceipt({
      receipt: reportObj,
      headSha: reportObj.head.sha,
      architectureDigest: '0'.repeat(64),
    });
    assert.equal(archMismatch.ok, false);
    assert.equal(archMismatch.code, 'CI_RECEIPT_INVALID');

    writeFileDeep(repo, 'src/domain/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b) + 0;\n}\n');
    commitAll(repo, 'chore: advance head');
    const staleHeadRes = await runAegisCliAsync(repo, ['check', '--ci', '--base', 'base-ref', '--receipt', receiptPath, '--json']);
    assert.equal(staleHeadRes.status, 1);
    const staleHeadReport = parseJsonResult(staleHeadRes, 'stale head receipt');
    assert.equal(staleHeadReport.results.find((step) => step.name === 'ci_receipt')?.code, 'CI_RECEIPT_INVALID');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('AC-4: parseReportArgs estrito e retrocompatibilidade de aegis.report.v1 sem carimbos', async () => {
  assert.deepEqual(parseReportArgs([]), { emitJson: false, markdown: false, explain: false });
  assert.deepEqual(parseReportArgs(['--json']), { emitJson: true, markdown: false, explain: false });
  assert.deepEqual(parseReportArgs(['--markdown']), { emitJson: false, markdown: true, explain: false });
  assert.deepEqual(parseReportArgs(['--explain']), { emitJson: false, markdown: false, explain: true });
  assert.throws(() => parseReportArgs(['--json', '--markdown']), /incompatible_flags:--json,--markdown/);
  assert.throws(() => parseReportArgs(['--json', '--explain']), /incompatible_flags:--json,--explain/);
  assert.throws(() => parseReportArgs(['--unknown']), /unknown_argument:--unknown/);

  const repo = createMinimalCiRepo({ withTests: false });
  try {
    const [res1, res2, mdRes, badCombo] = await Promise.all([
      runAegisCliAsync(repo, ['report', '--json']),
      runAegisCliAsync(repo, ['report', '--json']),
      runAegisCliAsync(repo, ['report', '--markdown']),
      runAegisCliAsync(repo, ['report', '--json', '--markdown']),
    ]);
    assert.equal(res1.status, 0);
    assert.equal(res2.status, 0);
    const report1 = parseJsonResult(res1, 'report bare 1');
    const report2 = parseJsonResult(res2, 'report bare 2');

    assert.equal(report1.schema, 'aegis.report.v1');
    assert.ok(report1.head && typeof report1.head.sha === 'string');
    assert.equal(report1.workingTreeClean, true);
    assert.equal(report1.contract.present, false);
    assert.equal(report1.contract.risk, null);
    assert.equal(report1.lastCheck, null);
    assert.equal(report1.review, null);
    assert.ok(typeof report1.reportDigest === 'string' && report1.reportDigest.length === 64);
    assert.equal(report1.reportDigest, report2.reportDigest);

    assert.equal(mdRes.status, 0);
    assert.ok(mdRes.stdout.includes('## Aegis Review Packet'));
    assert.ok(mdRes.stdout.includes('### Rastreabilidade AC -> Teste'));
    assert.ok(mdRes.stdout.includes('### Limites explícitos'));
    assert.equal(badCombo.status, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: A2 reportDigest obrigatório em formato sha256 hex de 64 chars', () => {
  const headSha = 'a'.repeat(40);
  const payload = {
    schema: 'aegis.report.v1',
    head: { sha: headSha },
    architectureDigest: null,
    contract: { sealed: true },
    lastCheck: { stateDigest: 'state-1', scenarioTrace: [{ id: 'AC-1' }] },
    review: { verdict: 'PASS' },
  };
  const valid = { ...payload, reportDigest: canonicalDigest(payload) };
  assert.equal(validateCheckReceipt({ receipt: valid, headSha, architectureDigest: null }).ok, true);

  const { reportDigest: _omitted, ...withoutDigest } = valid;
  for (const receipt of [
    withoutDigest,
    { ...payload, reportDigest: null },
    { ...payload, reportDigest: 42 },
    { ...payload, reportDigest: 'abc123' },
    { ...payload, reportDigest: 'A'.repeat(64) },
    { ...payload, reportDigest: 'g'.repeat(64) },
    { ...payload, reportDigest: '0'.repeat(64) },
  ]) {
    const res = validateCheckReceipt({ receipt, headSha, architectureDigest: null });
    assert.equal(res.ok, false, JSON.stringify(receipt.reportDigest));
    assert.equal(res.code, 'CI_RECEIPT_INVALID');
    assert.match(res.reason, /reportDigest/u);
  }
});
