import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { verifyContract } from '../../../lib/contract_verifier.mjs';
import { formatPreCommitReport } from '../../../lib/doctor.mjs';
import { humanEnvFor, initGitRepo, runAegisCli, sealContractInTest, validCalcContractData, writeContractInRepo, writeFileDeep } from '../_helpers.mjs';

const REVIEW_DIGEST = 'a'.repeat(64);

function contractDataFor(risk) {
  return validCalcContractData({ risk: risk === 'alto' ? 'high' : 'normal' });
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
  writeContractInRepo(repo, contractDataFor(risk));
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

function runActJson(repo, payload) {
  const cli = resolve(import.meta.dirname, '../../../aegis_cli.mjs');
  return spawnSync(process.execPath, [cli, 'act'], {
    cwd: repo,
    env: humanEnvFor(repo),
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
}

function makeDeletionContract(extra = {}) {
  return {
    authorizedFiles: ['src/dead.mjs', 'src/calc.mjs', 'src/calc.test.mjs'],
    scope: ['Remover src/dead.mjs e limpar import em src/calc.mjs.'],
    decisions: ['Manter src/calc.mjs funcionando sem src/dead.mjs.'],
    scenarios: [
      ['main', 'remover dead', 'src/dead.mjs existe na base', 'src/dead.mjs é removido', 'add funciona sem src/dead.mjs'],
      ['boundary', 'soma zero', 'entradas 0 e 0', 'add é chamado', 'retorna 0'],
    ],
    ...extra,
  };
}

async function setupDeletionRepo({ extraFiles = {}, withSymlink = false, seal = true, contract = null } = {}) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-close-del-'));
  writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    lintCommand: null,
    typecheckCommand: null,
    testCommand: ['node', '--test', 'src/calc.test.mjs'],
  }, null, 2));
  writeFileDeep(repo, '.gitignore', 'node_modules\n.harness/runtime/\n');
  writeFileDeep(repo, 'src/dead.mjs', 'export const dead = 1;\n');
  writeFileDeep(repo, 'src/calc.mjs', 'import { dead } from "./dead.mjs";\nexport const add = (a, b) => a + b + (dead - 1);\n');
  writeFileDeep(repo, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    "test('AC-1 remover dead', () => { assert.equal(add(1, 2), 3); });",
    "test('AC-2 soma zero', () => { assert.equal(add(0, 0), 0); });",
  ].join('\n') + '\n');
  for (const [relPath, content] of Object.entries(extraFiles)) writeFileDeep(repo, relPath, content);
  if (withSymlink) symlinkSync('dead.mjs', resolve(repo, 'src/link.mjs'));
  initGitRepo(repo, { message: 'base commit' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeContractInRepo(repo, contract ?? makeDeletionContract());
  if (seal) {
    const sealed = await sealContractInTest(repo);
    assert.equal(sealed.status, 0, sealed.stdout + sealed.stderr);
  }
  return { repo, baseSha, contractPath: resolve(repo, '.harness/runtime/contract.md') };
}

function applyDeadDeletion(repo) {
  rmSync(resolve(repo, 'src/dead.mjs'));
  writeFileDeep(repo, 'src/calc.mjs', 'export const add = (a, b) => a + b;\n');
  writeFileDeep(repo, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import { existsSync } from 'node:fs';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    "test('AC-1 remover dead', () => { assert.equal(existsSync('src/dead.mjs'), false); assert.equal(add(1, 2), 3); });",
    "test('AC-2 soma zero', () => { assert.equal(add(0, 0), 0); });",
  ].join('\n') + '\n');
}

test('AC-1 close aceita deleção de arquivo autorizado existente na base e repete sem erro', async () => {
  const { repo } = await setupDeletionRepo();
  const actFixture = await setupDeletionRepo();
  try {
    applyDeadDeletion(repo);
    const first = runAegisCli(repo, ['close', '--json']);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const firstJson = JSON.parse(first.stdout);
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.code, 'CLOSE_PASS');
    assert.equal(firstJson.staged.ok, true);
    const cached = execFileSync('git', ['diff', '--cached', '--name-status'], { cwd: repo, encoding: 'utf8' });
    assert.match(cached, /^D\tsrc\/dead\.mjs$/mu);
    assert.equal(runAegisCli(repo, ['verify-staged']).status, 0);

    const repeat = runAegisCli(repo, ['close', '--json']);
    assert.equal(repeat.status, 0, repeat.stdout + repeat.stderr);
    assert.equal(JSON.parse(repeat.stdout).code, 'CLOSE_PASS');
    const cachedAfter = execFileSync('git', ['diff', '--cached', '--name-status'], { cwd: repo, encoding: 'utf8' });
    assert.match(cachedAfter, /^D\tsrc\/dead\.mjs$/mu);

    applyDeadDeletion(actFixture.repo);
    const observed = JSON.parse(runAegisCli(actFixture.repo, ['observe']).stdout);
    const actRes = runActJson(actFixture.repo, { action: 'close', revision: observed.revision, payload: {} });
    assert.equal(actRes.status, 0, actRes.stdout + actRes.stderr);
    const actJson = JSON.parse(actRes.stdout);
    assert.equal(actJson.state, 'READY_TO_COMMIT');
    assert.equal(actJson.result.code, 'CLOSE_PASS');
    assert.deepEqual(actJson.errors, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(actFixture.repo, { recursive: true, force: true });
  }
});

test('AC-2 deleção de arquivo não autorizado bloqueia e não é stageada pelo close', async () => {
  const { repo } = await setupDeletionRepo({ extraFiles: { 'src/other.mjs': 'export const other = 1;\n' } });
  try {
    applyDeadDeletion(repo);
    rmSync(resolve(repo, 'src/other.mjs'));
    const closed = runAegisCli(repo, ['close', '--json']);
    assert.notEqual(closed.status, 0);
    assert.equal(JSON.parse(closed.stdout).ok, false);
    const cached = execFileSync('git', ['diff', '--cached', '--name-status'], { cwd: repo, encoding: 'utf8' });
    assert.equal(cached.includes('src/other.mjs'), false);
    const status = execFileSync('git', ['status', '--short'], { cwd: repo, encoding: 'utf8' });
    assert.match(status, /^ D src\/other\.mjs$/mu);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3 caminho autorizado ausente na base falha com CONTRACT_MISSING_FILE_REF e preserva :novo', async () => {
  const { repo, baseSha, contractPath } = await setupDeletionRepo({ seal: false });
  try {
    writeContractInRepo(repo, makeDeletionContract({ authorizedFiles: ['src/typo.mjs', 'src/calc.mjs'] }));
    const typo = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(typo.ok, false);
    assert.equal(typo.failureCode, 'CONTRACT_MISSING_FILE_REF');

    writeContractInRepo(repo, makeDeletionContract({ authorizedFiles: ['src/created.mjs:novo', 'src/calc.mjs'] }));
    const created = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(created.ok, true, JSON.stringify(created.diagnostics));

    writeContractInRepo(repo, makeDeletionContract());
    applyDeadDeletion(repo);
    const defaultVerify = verifyContract({ repositoryRoot: repo, contractPath });
    assert.equal(defaultVerify.ok, false);
    assert.equal(defaultVerify.failureCode, 'CONTRACT_MISSING_FILE_REF');

    const unsealedClose = runAegisCli(repo, ['close', '--json']);
    assert.notEqual(unsealedClose.status, 0);
    assert.equal(JSON.parse(unsealedClose.stdout).code, 'CONTRACT_MISSING_FILE_REF');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4 symlink, diretório e caminho fora do repo permanecem fail-closed no close', async () => {
  const { repo, baseSha, contractPath } = await setupDeletionRepo({ withSymlink: true, seal: false });
  try {
    rmSync(resolve(repo, 'src/link.mjs'));
    writeContractInRepo(repo, makeDeletionContract({ authorizedFiles: ['src/link.mjs', 'src/calc.mjs'] }));
    const trackedSymlink = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(trackedSymlink.ok, false);
    assert.equal(trackedSymlink.failureCode, 'CONTRACT_MISSING_FILE_REF');

    rmSync(resolve(repo, 'src/dead.mjs'));
    symlinkSync('missing-target.mjs', resolve(repo, 'src/dead.mjs'));
    writeContractInRepo(repo, makeDeletionContract());
    const brokenSymlink = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(brokenSymlink.ok, false);
    assert.ok(brokenSymlink.diagnostics.some((d) => d.code === 'CONTRACT_UNSAFE_FILE_REF'), JSON.stringify(brokenSymlink.diagnostics));

    rmSync(resolve(repo, 'src/dead.mjs'));
    mkdirSync(resolve(repo, 'src/dead.mjs'));
    const dirReplace = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(dirReplace.ok, false);
    assert.equal(dirReplace.failureCode, 'CONTRACT_UNSAFE_FILE_REF');

    writeContractInRepo(repo, makeDeletionContract({ authorizedFiles: ['../escape.mjs', 'src/calc.mjs'] }));
    const outside = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(outside.ok, false);
    assert.equal(outside.failureCode, 'CONTRACT_OUTSIDE_BOUNDARY');

    rmSync(resolve(repo, 'src/dead.mjs'), { recursive: true });
    writeFileDeep(repo, 'src/dead.mjs', 'export const dead = 1;\n');
    writeContractInRepo(repo, makeDeletionContract({ scope: ['Remover diretório src/missing-dir/.'] }));
    const missingDir = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(missingDir.ok, false);
    assert.equal(missingDir.failureCode, 'CONTRACT_MISSING_FILE_REF');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5 referência textual só isenta arquivo autorizado deletado da base e bloqueia ausente não autorizado', async () => {
  const { repo, baseSha, contractPath } = await setupDeletionRepo({
    extraFiles: { 'src/other.mjs': 'export const other = 1;\n' },
    seal: false,
  });
  try {
    applyDeadDeletion(repo);
    rmSync(resolve(repo, 'src/other.mjs'));
    const allowedText = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(allowedText.ok, true, JSON.stringify(allowedText.diagnostics));
    assert.deepEqual(allowedText.diagnostics, []);

    writeContractInRepo(repo, makeDeletionContract({
      scope: ['Remover src/dead.mjs e revisar src/other.mjs.'],
    }));
    const unauthDeletedRef = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(unauthDeletedRef.ok, false);
    assert.ok(unauthDeletedRef.diagnostics.some((d) => d.code === 'CONTRACT_MISSING_FILE_REF' && d.evidence?.field === '/scope/0'));

    writeContractInRepo(repo, makeDeletionContract({
      decisions: ['Conferir src/ghost.mjs após limpeza.'],
    }));
    const ghostRef = verifyContract({ repositoryRoot: repo, contractPath, allowDeletedFromBaseSha: baseSha });
    assert.equal(ghostRef.ok, false);
    assert.ok(ghostRef.diagnostics.some((d) => d.code === 'CONTRACT_MISSING_FILE_REF' && d.evidence?.field === '/decisions/0'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
