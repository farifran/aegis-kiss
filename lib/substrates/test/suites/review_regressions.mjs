import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { demandDigest } from '../../../lib/compact_driver.mjs';
import { contractData, humanEnvFor, initGitRepo, rootDir, runAegisCli, sealContractInTest, writeContractFixture } from '../_helpers.mjs';

function closeRepo(projectConfig) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-review-close-'));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify(projectConfig, null, 2)}\n`);
  writeFileSync(resolve(repo, 'src/calc.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(resolve(repo, 'src/calc.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './calc.mjs';\ntest('AC-1: soma', () => { assert.equal(add(2, 3), 5); });\ntest('AC-2: zero', () => { assert.equal(add(4, 0), 4); });\n");
  initGitRepo(repo);
  return repo;
}

async function sealCalcRepo(repo, env) {
  writeContractFixture(resolve(repo, '.harness/runtime/contract.md'), contractData({
    scope: ['Ajustar `add` em `src/calc.mjs`.'],
    authorizedFiles: ['src/calc.mjs', 'src/calc.test.mjs'],
    scenarios: [
      ['soma', 'dois inteiros', 'add é chamado', 'retorna a soma'],
      ['zero', 'inteiro e zero', 'add é chamado', 'retorna o inteiro'],
    ],
  }));
  assert.equal(runAegisCli(repo, ['record-review', 'PASS'], env).status, 0);
  const sealed = await sealContractInTest(repo, { env });
  assert.equal(sealed.status, 0, sealed.stderr);
}

test('close falha fechado quando syntaxProbe é inválido', async () => {
  const repo = closeRepo({
    sourceRoots: ['src'],
    syntaxProbe: { cases: [{ file: 'src/calc.mjs', call: 123, args: [2, 3], expect: 5 }] },
  });
  try {
    const env = humanEnvFor(repo);
    await sealCalcRepo(repo, env);
    writeFileSync(resolve(repo, 'src/calc.mjs'), 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    const closed = runAegisCli(repo, ['close', '--json'], env);
    assert.notEqual(closed.status, 0, `${closed.stdout}\n${closed.stderr}`);
    const payload = JSON.parse(closed.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'PROBE_CONFIG_INVALID');
    assert.match(payload.errors[0], /syntaxProbe inválido/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('demanda >4 KB preserva perguntas do Detector no fluxo de aprovação', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-review-demand-'));
  try {
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
    writeFileSync(resolve(repo, 'src/calc.mjs'), 'export function add(a, b) { return a + b; }\n');
    initGitRepo(repo);
    const demand = `ajustar add em src/calc.mjs ${'x'.repeat(5000)}`;
    assert.ok(Buffer.byteLength(demand, 'utf8') > 4096);
    writeFileSync(resolve(repo, '.harness/runtime/brief-meta.json'), `${JSON.stringify({
      schema: 'aegis.brief_meta.v1', intent: demand, baseCommitSha: null,
    }, null, 2)}\n`);
    writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
    writeFileSync(resolve(repo, '.harness/runtime/questions.json'), `${JSON.stringify({
      trigger: 'material_gap',
      source: 'ambiguity_hunter',
      demandDigest: demandDigest(demand),
      answers: null,
      questions: [{
        assumption: 'Somar como número',
        challenge: 'Concatenar muda o total',
        consequence: 'Resultado observável muda',
        evidence: 'UNKNOWN: coerção não definida na demanda',
        options: ['Somar números', 'Concatenar texto'],
        recommended: 0,
        recommendedReason: 'A demanda pede soma',
        default: 'Somar números',
      }],
    }, null, 2)}\n`);
    const observed = runAegisCli(repo, ['observe', '--json'], humanEnvFor(repo));
    assert.equal(observed.status, 0, `${observed.stdout}\n${observed.stderr}`);
    const envelope = JSON.parse(observed.stdout);
    assert.equal(envelope.action?.id, 'answer_questions');
    assert.equal(envelope.action?.context?.questions?.[0]?.assumption, 'Somar como número');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('README empacotado usa URLs absolutas do GitHub para docs fora do tarball', () => {
  const readme = readFileSync(resolve(rootDir, 'README.md'), 'utf8');
  assert.match(readme, /https:\/\/raw\.githubusercontent\.com\/farifran\/aegis-kiss\/main\/docs\/assets\/aegis-fluxo\.svg/);
  assert.match(readme, /https:\/\/github\.com\/farifran\/aegis-kiss\/blob\/main\/docs\/contrato-risco-alto\.md/);
  assert.match(readme, /https:\/\/github\.com\/farifran\/aegis-kiss\/blob\/main\/docs\/mcp\.md/);
  assert.match(readme, /https:\/\/github\.com\/farifran\/aegis-kiss\/blob\/main\/ARCHITECTURE\.md/);
  assert.equal(readme.includes('](docs/'), false);
  assert.equal(readme.includes('](ARCHITECTURE.md)'), false);
});
