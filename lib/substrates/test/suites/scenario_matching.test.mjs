import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { runProductCheck } from '../../../lib/product_checker.mjs';
import { checkFailureScenarioAnchors, checkScenarioCoverage } from '../../../lib/scenario_trace.mjs';
import { contractData, initGitRepo, runAegisCli, sealContractInTest, writeContractInRepo, writeFileDeep } from '../_helpers.mjs';

function testFileContent(titles) {
  return [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    ...titles.map((title) => `test(${JSON.stringify(title)}, () => { assert.equal(add(2, 3), 5); });`),
    '',
  ].join('\n');
}

function contractDataFor(scenarios, testFiles) {
  return contractData({
    scope: ['Ajustar add em src/calc.mjs.'],
    authorizedFiles: ['src/calc.mjs', ...testFiles],
    scenarios,
  });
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
  writeContractInRepo(repo, contractDataFor(scenarios, testFiles));
  assert.equal(runAegisCli(repo, ['record-review', 'PASS']).status, 0);
  assert.equal((await sealContractInTest(repo)).status, 0);
  writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) { return Number(a) + Number(b); }\n');
  return { repo, contractPath };
}

test('AC-1: desambigua cenários AC-* por igualdade exata normalizada ao título do contrato', async () => {
  const scenarios = [
    {
      id: 'AC-1',
      title: 'timeout do check no Stop',
      given: 'o check do Stop excede o orçamento',
      when: 'o hook Stop é executado',
      then: 'retorna CHECK_TIMEOUT',
    },
    {
      id: 'AC-2',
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
      'AC-1: timeout do check legado',
      'AC-2: orçamento do hook legado',
    ]));
    writeFileDeep(repo, 'src/timeout.test.mjs', testFileContent([
      'AC-1: timeout do check no stop',
      'AC-2: orçamento do hook stop',
    ]));
    const report = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(report.ok, true, JSON.stringify(report.results));
    const byId = new Map(report.scenarioTrace.map((entry) => [entry.id, entry]));
    assert.equal(byId.get('AC-1')?.file, 'src/timeout.test.mjs');
    assert.equal(byId.get('AC-1')?.title, 'AC-1: timeout do check no stop');
    assert.equal(byId.get('AC-2')?.file, 'src/timeout.test.mjs');
    assert.equal(byId.get('AC-2')?.title, 'AC-2: orçamento do hook stop');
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

test('AC-4: cenário ausente projeta nome de teste exato esperado', () => {
  const target = [];
  checkScenarioCoverage({
    contractData: { scenarios: [{ id: 'AC-1', title: 'soma dois números' }] },
    scenarios: 1, scenarioIds: ['AC-1'], entries: [{ file: 'src/calc.test.mjs', title: 'outro' }],
    contextLabel: 'aprovados', target,
  });
  assert.match(target.join('\n'), /"AC-1 soma dois números"/u);
});

test('AC-5: cenário failure exige âncoras camelCase como código no teste folha', () => {
  const contractData = {
    scenarios: [
      { id: 'AC-1', kind: 'main', title: 'merge válido', given: 'backup com exportedAt', when: 'importa', then: 'mescla monthlyLogs' },
      { id: 'AC-2', kind: 'failure', title: 'backup inválido', given: 'exportedAt ausente, monthlyLogs malformado', when: 'importa', then: 'lança Error sem mutar' },
    ],
  };
  // Substituição pelo formato interno: monthlyLogs só aparece no label.
  const substituted = [
    "it('AC-1 merge válido', () => { expect(importBackup(local, json).monthlyLogs.size).toBe(1); });",
    "it('AC-2 backup inválido', () => {",
    "  const cases = [['monthlyLogs malformado', { exportedAt: 1, monthlyLogsSerialized: [['k']] }]];",
    '  for (const [, payload] of cases) expect(() => importBackup(local, payload)).toThrow(Error);',
    '});',
  ].join('\n');
  const blocked = [];
  checkFailureScenarioAnchors({ contractData, testTexts: [substituted], target: blocked });
  assert.equal(blocked.length, 1);
  assert.match(blocked[0], /AC-2.*monthlyLogs/u);

  // Campo exato da demanda exercitado como código: passa.
  const exact = substituted.replace('monthlyLogsSerialized', 'monthlyLogs');
  const ok = [];
  checkFailureScenarioAnchors({ contractData, testTexts: [exact], target: ok });
  assert.deepEqual(ok, []);

  // Sem trecho localizável, quem reporta é o gate de cobertura, não este.
  const absent = [];
  checkFailureScenarioAnchors({ contractData, testTexts: ['sem testes aqui'], target: absent });
  assert.deepEqual(absent, []);
});

test('AC-6: âncora failure também na implementação e assinatura exportada de decisions', () => {
  const contractData = {
    decisions: ['Exportar função pura importBackup(local, backupJson); atomicidade antes de produzir estado.'],
    scenarios: [
      { id: 'AC-2', kind: 'failure', title: 'backup inválido', given: 'exportedAt ausente, monthlyLogs malformado', when: 'importa', then: 'lança Error sem mutar' },
    ],
  };
  const testText = "it('AC-2 backup inválido', () => { expect(() => importBackup(local, { exportedAt: 1, monthlyLogs: [] })).toThrow(Error); });";
  // Teste remendado, implementação derivada p/ formato interno e sem export citado: bloqueia os dois.
  const driftedImpl = 'export function mergeStates(local, raw) { return raw.monthlyLogsSerialized; }';
  const blocked = [];
  checkFailureScenarioAnchors({ contractData, testTexts: [testText], productTexts: [driftedImpl], target: blocked });
  assert.equal(blocked.length, 2);
  assert.match(blocked[0], /implementação alterada: exportedAt, monthlyLogs/u);
  assert.match(blocked[1], /decisions.*importBackup/u);
  // Implementação com campos exatos e export citado: passa. Menção em string/comentário não conta.
  const exactImpl = 'export function importBackup(local, backupJson) { const { exportedAt, monthlyLogs } = JSON.parse(backupJson); return { exportedAt, monthlyLogs }; }';
  const ok = [];
  checkFailureScenarioAnchors({ contractData, testTexts: [testText], productTexts: [exactImpl], target: ok });
  assert.deepEqual(ok, []);
  const gamed = [];
  checkFailureScenarioAnchors({ contractData, testTexts: [testText], productTexts: ["// importBackup exportedAt monthlyLogs\nconst x = 'export function importBackup exportedAt monthlyLogs';"], target: gamed });
  assert.equal(gamed.length, 2);
});
