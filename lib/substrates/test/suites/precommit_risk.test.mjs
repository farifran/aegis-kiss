import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { formatPreCommitReport } from '../../../lib/doctor.mjs';
import { initGitRepo, runAegisCli, sealContractInTest } from '../_helpers.mjs';

const REVIEW_DIGEST = 'a'.repeat(64);

function writeFileDeep(baseDir, relPath, content) {
  const target = resolve(baseDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function contractTextFor(risk) {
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
    `- Risco: ${risk}`,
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

async function setupCheckedRepo(risk) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-precommit-risk-'));
  writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    lintCommand: null,
    typecheckCommand: null,
    independentReviewerId: 'sec-reviewer',
  }, null, 2));
  writeFileDeep(repo, 'ARCHITECTURE.md', '# Arch\n- `R1` [hard]: regra base.\n');
  writeFileDeep(repo, '.gitignore', 'node_modules\n.harness/runtime/\n');
  writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileDeep(repo, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
    "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); });",
  ].join('\n') + '\n');
  initGitRepo(repo, { message: 'base commit' });
  assert.equal(runAegisCli(repo, ['brief', 'ajustar add em src/calc.mjs']).status, 0);
  writeFileDeep(repo, '.harness/runtime/contract.md', contractTextFor(risk));
  const reviewArgs = risk === 'alto'
    ? ['record-review', 'PASS', '--reviewer', 'sec-reviewer', '--review-digest', REVIEW_DIGEST]
    : ['record-review', 'PASS'];
  const review = runAegisCli(repo, reviewArgs);
  assert.equal(review.status, 0, review.stdout + review.stderr);
  const seal = await sealContractInTest(repo);
  assert.equal(seal.status, 0, seal.stdout + seal.stderr);
  writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
  writeFileDeep(repo, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
    "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); assert.equal(add(0, 0), 0); });",
  ].join('\n') + '\n');
  execFileSync('git', ['add', 'src/calc.mjs', 'src/calc.test.mjs'], { cwd: repo, encoding: 'utf8' });
  const check = runAegisCli(repo, ['check']);
  assert.equal(check.status, 0, check.stdout + check.stderr);
  return repo;
}

function registerS42(repo) {
  return runAegisCli(repo, [
    'record-review', '--stage', 'S4.2', 'PASS',
    '--reviewer', 'sec-reviewer', '--review-digest', REVIEW_DIGEST,
  ]);
}

test('AC-1: risco alto sem S4.2 bloqueia', async () => {
  const repo = await setupCheckedRepo('alto');
  try {
    const blocked = runAegisCli(repo, ['pre-commit', '--json']);
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
    const blockedJson = JSON.parse(blocked.stdout);
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.skipped, false);
    assert.equal(blockedJson.code, 'DIFF_REVIEW_REQUIRED');
    assert.ok(formatPreCommitReport(blockedJson).includes('DIFF_REVIEW_REQUIRED'));
    const s42 = registerS42(repo);
    assert.equal(s42.status, 0, s42.stdout + s42.stderr);
    const pass = runAegisCli(repo, ['pre-commit', '--json']);
    assert.equal(pass.status, 0, pass.stdout + pass.stderr);
    const passJson = JSON.parse(pass.stdout);
    assert.equal(passJson.ok, true);
    assert.equal(passJson.skipped, false);
    assert.equal(passJson.code, 'STAGED_CHECK_PASS');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: risco normal preservado', async () => {
  const repo = await setupCheckedRepo('normal');
  try {
    const res = runAegisCli(repo, ['pre-commit', '--json']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.skipped, false);
    assert.equal(json.code, 'STAGED_CHECK_PASS');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: S4.2 inválido bloqueia', async () => {
  const repo = await setupCheckedRepo('alto');
  try {
    const s42 = registerS42(repo);
    assert.equal(s42.status, 0, s42.stdout + s42.stderr);
    writeFileDeep(repo, '.harness/runtime/diff-review.json', '{bad json\n');
    const blocked = runAegisCli(repo, ['pre-commit', '--json']);
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
    const json = JSON.parse(blocked.stdout);
    assert.equal(json.ok, false);
    assert.equal(json.skipped, false);
    assert.equal(json.code, 'DIFF_REVIEW_INVALID');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
