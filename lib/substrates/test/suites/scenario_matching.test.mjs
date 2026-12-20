import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { runProductCheck } from '../../../lib/product_checker.mjs';
import { initGitRepo, runAegisCli, sealContractInTest } from '../_helpers.mjs';

function writeFileDeep(baseDir, relPath, content) {
  const target = resolve(baseDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function testFileContent(titles) {
  return [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    ...titles.map((title) => `test(${JSON.stringify(title)}, () => { assert.equal(add(2, 3), 5); });`),
    '',
  ].join('\n');
}

function contractTextFor(scenarios, testFiles) {
  const files = ['src/calc.mjs', ...testFiles];
  return [
    '# Contrato',
    '',
    '## Escopo',
    '- Ajustar add em src/calc.mjs.',
    '',
    '## Arquivos',
    ...files.map((file) => `- \`${file}\``),
    '',
    '## Decisões',
    '- Risco: normal',
    '',
    '## Casos de prova',
    ...scenarios.flatMap((scenario) => [
      `### ${scenario.id}: ${scenario.title}`,
      `- Dado: ${scenario.given}`,
      `- Quando: ${scenario.when}`,
      `- Então: ${scenario.then}`,
    ]),
    '',
  ].join('\n');
}

async function setupScenarioRepo({ scenarios, testFiles }) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-scenario-'));
  writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    lintCommand: null,
    typecheckCommand: null,
  }, null, 2));
  writeFileDeep(repo, 'ARCHITECTURE.md', '# Arch\n- `R1` [hard]: regra base.\n');
  writeFileDeep(repo, '.gitignore', 'node_modules\n.harness/runtime/\n');
  writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) { return a + b; }\n');
  for (const file of testFiles) writeFileDeep(repo, file, testFileContent(['base']));
  initGitRepo(repo, { message: 'base commit' });
  assert.equal(runAegisCli(repo, ['brief', 'ajustar add em src/calc.mjs']).status, 0);
  const contractPath = resolve(repo, '.harness/runtime/contract.md');
  writeFileDeep(repo, '.harness/runtime/contract.md', contractTextFor(scenarios, testFiles));
  assert.equal(runAegisCli(repo, ['record-review', 'PASS']).status, 0);
  assert.equal((await sealContractInTest(repo)).status, 0);
  writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) { return Number(a) + Number(b); }\n');
  return { repo, contractPath };
}

test('AC-1: desambigua cenários AC-* por igualdade exata normalizada ao título do contrato', async () => {
  const scenarios = [
    {
      id: 'AC-3',
      title: 'timeout do check no Stop',
      given: 'o check do Stop excede o orçamento',
      when: 'o hook Stop é executado',
      then: 'retorna CHECK_TIMEOUT',
    },
    {
      id: 'AC-4',
      title: 'orçamento do hook Stop',
      given: 'o orçamento Stop é configurado',
      when: 'os adaptadores compartilham o orçamento',
      then: 'usam a fonte única de timeout',
    },
  ];
  const { repo, contractPath } = await setupScenarioRepo({
    scenarios,
    testFiles: ['src/legacy.test.mjs', 'src/timeout.test.mjs'],
  });
  try {
    writeFileDeep(repo, 'src/legacy.test.mjs', testFileContent([
      'AC-3: timeout do check legado',
      'AC-4: orçamento do hook legado',
    ]));
    writeFileDeep(repo, 'src/timeout.test.mjs', testFileContent([
      'AC-3: timeout do check no stop',
      'AC-4: orçamento do hook stop',
    ]));
    const report = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(report.ok, true, JSON.stringify(report.results));
    const byId = new Map(report.scenarioTrace.map((entry) => [entry.id, entry]));
    assert.equal(byId.get('AC-3')?.file, 'src/timeout.test.mjs');
    assert.equal(byId.get('AC-3')?.title, 'AC-3: timeout do check no stop');
    assert.equal(byId.get('AC-4')?.file, 'src/timeout.test.mjs');
    assert.equal(byId.get('AC-4')?.title, 'AC-4: orçamento do hook stop');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: homônimos AC-* sem correspondência exata falham fechado mesmo compartilhando palavras', async () => {
  const scenarios = [
    {
      id: 'AC-1',
      title: 'validar timeout do stop',
      given: 'o timeout excede o limite',
      when: 'o stop é executado',
      then: 'retorna falha',
    },
    {
      id: 'AC-2',
      title: 'orçamento do hook',
      given: 'a configuração define adaptadores',
      when: 'o hook é executado',
      then: 'preserva a fonte única',
    },
  ];
  const { repo, contractPath } = await setupScenarioRepo({
    scenarios,
    testFiles: ['src/alpha.test.mjs', 'src/beta.test.mjs'],
  });
  try {
    writeFileDeep(repo, 'src/alpha.test.mjs', testFileContent([
      'AC-1: validar timeout legado',
      'AC-2: orçamento do hook legado',
    ]));
    writeFileDeep(repo, 'src/beta.test.mjs', testFileContent([
      'AC-1: validar timeout alternativo',
      'AC-2: orçamento do hook alternativo',
    ]));
    const report = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(report.ok, false);
    const productTests = report.results.find((result) => result.name === 'product_tests');
    assert.equal(productTests?.code, 'TEST_COVERAGE_OR_INTEGRITY_FAILED');
    const details = (productTests?.details ?? []).join('\n');
    assert.ok(details.includes('homônimos sem correspondência exata ao título do contrato'), details);
    assert.deepEqual(report.scenarioTrace, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: candidato único com título sem sobreposição lexical continua aceito', async () => {
  const scenarios = [
    {
      id: 'AC-1',
      title: 'validar timeout do stop',
      given: 'o timeout excede o limite',
      when: 'o stop é executado',
      then: 'retorna falha',
    },
    {
      id: 'AC-2',
      title: 'orçamento do hook',
      given: 'a configuração define adaptadores',
      when: 'o hook é executado',
      then: 'preserva a fonte única',
    },
  ];
  const { repo, contractPath } = await setupScenarioRepo({
    scenarios,
    testFiles: ['src/unique.test.mjs'],
  });
  try {
    writeFileDeep(repo, 'src/unique.test.mjs', testFileContent(['AC-1: adds positives', 'AC-2: multiplies numbers']));
    const report = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(report.ok, true, JSON.stringify(report.results));
    assert.equal(report.scenarioTrace.length, 2);
    const byId = new Map(report.scenarioTrace.map((entry) => [entry.id, entry]));
    assert.equal(byId.get('AC-1')?.file, 'src/unique.test.mjs');
    assert.equal(byId.get('AC-1')?.title, 'AC-1: adds positives');
    assert.equal(byId.get('AC-2')?.file, 'src/unique.test.mjs');
    assert.equal(byId.get('AC-2')?.title, 'AC-2: multiplies numbers');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
