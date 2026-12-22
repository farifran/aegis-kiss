import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { contractSemantics, computeContractSemanticDigest } from '../../../lib/contract_json.mjs';
import {
  buildVerifyContractOutcome,
  scenarioIdsFromData,
  verifyContract,
} from '../../../lib/contract_verifier.mjs';
import { initGitRepo, writeContractFixture } from '../_helpers.mjs';

const corpusPath = resolve(import.meta.dirname, '../fixtures/contract_corpus.json');
const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
const casesById = new Map(corpus.cases.map((entry) => [entry.id, entry]));

function evaluateCase(caseDef) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-contract-corpus-'));
  try {
    for (const [relPath, content] of Object.entries(caseDef.files)) {
      mkdirSync(dirname(resolve(repo, relPath)), { recursive: true });
      writeFileSync(resolve(repo, relPath), content);
    }
    if (typeof caseDef.architecture === 'string') {
      writeFileSync(resolve(repo, 'ARCHITECTURE.md'), caseDef.architecture);
    }
    initGitRepo(repo);
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeContractFixture(contractPath, caseDef.data);

    const result = verifyContract({ repositoryRoot: repo, contractPath });
    const outcome = buildVerifyContractOutcome({ result, dryRun: true });
    return {
      outcome: {
        ok: outcome.ok,
        code: outcome.code,
        fixHint: outcome.fixHint,
        risk: outcome.risk,
        declaredRisk: outcome.declaredRisk,
        inferredRisk: outcome.inferredRisk,
        riskSignals: outcome.riskSignals,
        authorizedPaths: outcome.authorizedPaths,
        scenarioCount: outcome.scenarioCount,
        diagnosticCodes: (outcome.diagnostics ?? []).map((diagnostic) => diagnostic.code ?? null),
        warnings: outcome.warnings,
      },
      scenarioIds: scenarioIdsFromData(caseDef.data),
      semanticDigest: computeContractSemanticDigest(caseDef.data),
      semantics: contractSemantics(caseDef.data),
    };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function assertCaseMatchesGolden(caseDef) {
  const actual = evaluateCase(caseDef);
  assert.deepEqual(actual, caseDef.expected, `divergência de corpus no caso "${caseDef.id}"`);
  return actual;
}

test('AC-1: corpus congelado JSON — positivos e cosméticos', () => {
  assert.equal(corpus.schema, 'aegis.contract_corpus.v1');
  const positiveCases = corpus.cases.filter((entry) => entry.group === 'positive' || entry.group === 'cosmetic');
  assert.ok(positiveCases.length >= 4, 'corpus deve conter casos positivos e cosméticos suficientes');
  for (const caseDef of positiveCases) {
    assert.equal(caseDef.expected.outcome.ok, true, `golden positivo inválido em "${caseDef.id}"`);
    const actual = assertCaseMatchesGolden(caseDef);
    assert.equal(actual.outcome.ok, true, `caso positivo rejeitado: "${caseDef.id}"`);
  }
  const base = casesById.get('positive-basic-pt');
  const cosmetic = casesById.get('positive-cosmetic-equivalent');
  assert.ok(base && cosmetic, 'corpus deve ter o par base/cosmético');
  assert.equal(cosmetic.expected.semanticDigest, base.expected.semanticDigest, 'variante cosmética deve compartilhar o digest da base');
});

test('AC-2: corpus congelado JSON — rejeições e diagnósticos', () => {
  const negativeCases = corpus.cases.filter((entry) => entry.group === 'negative');
  assert.ok(negativeCases.length >= 10, 'corpus deve cobrir rejeições suficientes');
  for (const caseDef of negativeCases) {
    assert.equal(caseDef.expected.outcome.ok, false, `golden negativo inválido em "${caseDef.id}"`);
    assert.ok(caseDef.expected.outcome.code, `golden negativo sem code em "${caseDef.id}"`);
    assert.equal(typeof caseDef.expected.outcome.fixHint, 'string', `golden negativo sem fixHint em "${caseDef.id}"`);
    assert.ok(caseDef.expected.outcome.fixHint.length > 0, `fixHint vazio em "${caseDef.id}"`);
    const actual = assertCaseMatchesGolden(caseDef);
    assert.equal(actual.outcome.ok, false, `caso negativo aceito: "${caseDef.id}"`);
    assert.ok(actual.outcome.diagnosticCodes.length > 0, `caso negativo sem diagnóstico: "${caseDef.id}"`);
  }
});

test('AC-3: risco efetivo e determinismo do oráculo', () => {
  const riskCases = corpus.cases.filter((entry) => entry.group === 'risk');
  assert.ok(riskCases.length >= 3, 'corpus deve cobrir risco declarado e inferido');
  for (const caseDef of riskCases) {
    const first = assertCaseMatchesGolden(caseDef);
    const second = evaluateCase(caseDef);
    assert.deepEqual(second, first, `execução repetida divergiu no caso "${caseDef.id}"`);
  }
  const declaredHigh = casesById.get('risk-declared-high');
  const inferredRemoval = casesById.get('risk-inferred-test-removal');
  const inferredFanout = casesById.get('risk-inferred-high-fanout');
  assert.equal(declaredHigh?.expected.outcome.declaredRisk, 'high');
  assert.equal(declaredHigh?.expected.outcome.inferredRisk, 'normal');
  assert.equal(inferredRemoval?.expected.outcome.declaredRisk, 'normal');
  assert.equal(inferredRemoval?.expected.outcome.inferredRisk, 'high');
  assert.deepEqual(
    inferredRemoval?.expected.outcome.riskSignals.map((signal) => signal.code),
    ['TEST_RETIREMENT_OR_REMOVAL'],
  );
  assert.deepEqual(
    inferredFanout?.expected.outcome.riskSignals.map((signal) => signal.code),
    ['HIGH_FANOUT_SCOPE'],
  );
});
