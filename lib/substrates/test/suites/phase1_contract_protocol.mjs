import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { buildDecisionTemplate, computeContractSemanticDigest, contractSemantics } from '../../../lib/contract_json.mjs';
import {
  buildVerifyContractOutcome,
  validateContractContinuity,
  validateContractStamp,
  validateReviewStamp,
  verifyContract,
  writeContractVerificationStamp,
  writeReviewStamp,
} from '../../../lib/contract_verifier.mjs';
import { buildDiscoveryAssessment } from '../../../lib/discovery_assessment.mjs';
import {
  CONTRACT_ERROR_CATALOG,
  CONTRACT_SEMANTICS_SCHEMA,
  CONTRACT_STAMP_SCHEMA,
  REVIEW_STAMP_SCHEMA,
} from '../../../lib/protocol_manifest.mjs';
import { observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { contractData, initGitRepo, writeContractFixture } from '../_helpers.mjs';

function makeTempRepo(prefix) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  writeFileSync(resolve(repo, 'src/calc.ts'), [
    'export function calculateTax(amount: number): number {',
    '  if (!Number.isFinite(amount) || amount < 0) return 0;',
    '  return amount * 0.1;',
    '}',
    '',
  ].join('\n'));
  writeFileSync(resolve(repo, 'src/calc.test.ts'), 'export const ok = true;\n');
  initGitRepo(repo);
  return repo;
}

function baseSemanticContract() {
  return contractData({
    scope: ['Ajustar `calculateTax` em `src/calc.ts` para rejeitar valores negativos (100) na porta `http:8080`.'],
    authorizedFiles: ['src/calc.ts', 'src/calc.test.ts'],
    outOfScope: ['src/billing.ts', 'Documentação externa'],
    decisions: ['Manter zero dependências externas.'],
    scenarios: [
      ['valor positivo', 'valor positivo finito', 'calculateTax é chamado', 'retorna 10% do valor'],
      ['valor negativo', 'valor negativo ou NaN', 'calculateTax é chamado', 'retorna 0'],
    ],
  });
}

function cloneData(data) {
  return JSON.parse(JSON.stringify(data));
}

function makeCosmeticVariant() {
  const data = cloneData(baseSemanticContract());
  data.scope = ['Ajustar **calculateTax** em `src/calc.ts:L1-L4` para rejeitar valores negativos (100) na porta `http:8080`.'];
  data.authorizedFiles.reverse();
  data.outOfScope.reverse();
  // Cenários não revertem: IDs AC-1..N são gerados por posição na autoria.
  return data;
}

function writeAndCheckContract(repo, filename, data) {
  const filePath = resolve(repo, '.harness/runtime', filename);
  writeContractFixture(filePath, data);
  const verified = verifyContract({ repositoryRoot: repo, contractPath: filePath });
  return { verified, outcome: buildVerifyContractOutcome({ result: verified, dryRun: true }) };
}

test('AC-1: Brief não injeta esqueleto; template JSON e contrato JSON verificável', () => {
  const repo = makeTempRepo('aegis-p1-ac1-');
  try {
    const template = buildDecisionTemplate();
    assert.deepEqual(Object.keys(template), ['authorizedFiles', 'scope', 'outOfScope', 'decisions', 'scenarios']);
    assert.equal(template.scenarios.length, 2);

    const briefWithoutContract = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Ajustar calculateTax em src/calc.ts',
      workspaceObservation: observeWorkspace(repo),
    });
    assert.equal(briefWithoutContract.hasActiveContract, false);
    const mdWithoutContract = renderBriefMarkdown(briefWithoutContract);
    assert.equal(mdWithoutContract.includes('## Esqueleto mínimo do contrato'), false, 'template vem do envelope, não do brief (Fase 3)');
    assert.equal(mdWithoutContract.includes('**Próximo passo:**'), false, 'brief sem rodapé de fluxo (Fase 3)');
    assert.ok(mdWithoutContract.length < 4000, `brief compacto esperado (<4000), veio ${mdWithoutContract.length}`);

    const filledContractPath = resolve(repo, '.harness/runtime/contract.md');
    writeContractFixture(filledContractPath, baseSemanticContract());
    const verified = verifyContract({ repositoryRoot: repo, contractPath: filledContractPath });
    assert.equal(verified.ok, true, `contrato JSON deveria passar: ${JSON.stringify(verified.errors)}`);

    const briefWithContract = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Ajustar calculateTax em src/calc.ts',
      workspaceObservation: observeWorkspace(repo),
    });
    assert.equal(briefWithContract.hasActiveContract, true);
    assert.equal(renderBriefMarkdown(briefWithContract).includes('## Esqueleto mínimo do contrato'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: Sem validação de faixas de linha, mantendo arquivo e símbolo no arquivo inteiro', () => {
  const repo = makeTempRepo('aegis-p1-ac2-');
  const minimalScenarios = [
    ['caso 1', 'a', 'b', 'c'],
    ['caso 2', 'd', 'e', 'f'],
  ];
  try {
    const valid = writeAndCheckContract(repo, 'valid-line-free.md', contractData({
      scope: ['Atualizar `calculateTax` (`src/calc.ts`) e ignorar sufixo `src/calc.ts:L9999` ou `src/calc.ts:L50-L999`.'],
      authorizedFiles: ['src/calc.ts'],
      outOfScope: ['src/never_created.ts não deve falhar por estar fora do escopo.'],
      scenarios: minimalScenarios,
    }));
    assert.equal(valid.verified.ok, true, `contrato válido sem linhas falhou: ${JSON.stringify(valid.verified.errors)}`);
    assert.equal(valid.verified.errors.some((e) => e.includes('Faixa de linhas inválida')), false);

    const badSymNoLine = writeAndCheckContract(repo, 'bad-symbol-noline.md', contractData({
      scope: ['Atualizar `missingSymbolFn` (`src/calc.ts`).'],
      authorizedFiles: ['src/calc.ts'],
      scenarios: minimalScenarios,
    }));
    assert.equal(badSymNoLine.verified.ok, false);
    assert.equal(badSymNoLine.outcome.code, 'CONTRACT_SYMBOL_NOT_FOUND');

    const badSymWithLine = writeAndCheckContract(repo, 'bad-symbol-line.md', contractData({
      scope: ['Atualizar `ghostSymbolFn` (`src/calc.ts:L1-L2`).'],
      authorizedFiles: ['src/calc.ts'],
      scenarios: minimalScenarios,
    }));
    assert.equal(badSymWithLine.verified.ok, false);
    assert.equal(badSymWithLine.outcome.code, 'CONTRACT_SYMBOL_NOT_FOUND');

    const missingFile = writeAndCheckContract(repo, 'missing-file.md', contractData({
      scope: ['Alterar `src/does_not_exist.ts`.'],
      authorizedFiles: ['src/does_not_exist.ts'],
      scenarios: minimalScenarios,
    }));
    assert.equal(missingFile.verified.ok, false);
    assert.equal(missingFile.outcome.code, 'CONTRACT_MISSING_FILE_REF');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function assertSemanticFuzzInputs() {
  const weirdInputs = [
    null, undefined, '', '   \n\t\n',
    '<!-- comentário sem fechar\n## Escopo\n- x',
    '```markdown\n## Escopo\n- dentro de fence sem fechar',
    '## Casos de prova\n### AC-1\n- Dado: a\n- Quando: b\n- Então: c\n### AC-1\n- Dado: a\n- Quando: b\n- Então: c\n',
    '## Escopo\n- Unicode 🚀 café naïve Ω\n<!-- <!-- nested --> -->',
  ];
  for (const input of weirdInputs) {
    const sem = contractSemantics(/** @type {any} */ (input));
    assert.equal(sem.schema, CONTRACT_SEMANTICS_SCHEMA);
    assert.ok(Array.isArray(sem.scope) && Array.isArray(sem.authorizedFiles) && Array.isArray(sem.scenarios));
    assert.match(computeContractSemanticDigest(/** @type {any} */ (input)), /^[0-9a-f]{64}$/u);
  }
}

test('AC-3: Digest semântico canônico estável em edições cosméticas, sensível a semânticas e resiliente a fronteiras', async () => {
  const base = baseSemanticContract();
  const baseDigest = computeContractSemanticDigest(base);
  const cosmeticVariant = makeCosmeticVariant();
  assert.equal(computeContractSemanticDigest(cosmeticVariant), baseDigest);
  assert.deepEqual(contractSemantics(cosmeticVariant), contractSemantics(base));

  const mutate = (fn) => { const data = cloneData(base); fn(data); return data; };
  const semanticMutations = [
    ['scope', mutate((d) => { d.scope = [d.scope[0].replace('rejeitar valores negativos', 'arredondar valores negativos')]; })],
    ['numeric-parens', mutate((d) => { d.scope = [d.scope[0].replace('(100)', '(200)')]; })],
    ['port-number', mutate((d) => { d.scope = [d.scope[0].replace('http:8080', 'http:9090')]; })],
    ['file-path', mutate((d) => { d.authorizedFiles[1].path = 'src/other.test.ts'; })],
    ['file-new-flag', mutate((d) => { d.authorizedFiles[1].isNew = true; })],
    ['out-of-scope', mutate((d) => { d.outOfScope = ['src/billing.ts', 'Scripts de deploy']; })],
    ['risk', mutate((d) => { d.risk = 'high'; })],
    ['decision', mutate((d) => { d.decisions = ['Permitir cache em memória.']; })],
    ['scenario-id', mutate((d) => { d.scenarios[1].id = 'AC-9'; })],
    ['scenario-given', mutate((d) => { d.scenarios[1].given = 'valor NaN ou Infinity'; })],
    ['scenario-when', mutate((d) => { d.scenarios[0].when = 'calculateTax recebe entrada'; })],
    ['scenario-then', mutate((d) => { d.scenarios[0].then = 'retorna 15% do valor'; })],
  ];
  for (const [label, mutated] of semanticMutations) {
    assert.notEqual(computeContractSemanticDigest(mutated), baseDigest, `Mutação "${label}" deveria alterar digest`);
  }
  assertSemanticFuzzInputs();

  const repo = makeTempRepo('aegis-p1-ac3-seal-');
  try {
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const stampPath = resolve(repo, '.harness/runtime/contract-verified.json');
    writeContractFixture(contractPath, base);
    await writeContractVerificationStamp({
      stampPath, contractData: base, sourceRoots: ['src'], authorizedPaths: ['src/calc.ts', 'src/calc.test.ts'], repositoryRoot: repo,
    });
    writeContractFixture(contractPath, cosmeticVariant);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath }).ok, true);

    const changed = cloneData(base);
    changed.scenarios[1].then = 'lança erro';
    writeContractFixture(contractPath, changed);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath }).ok, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: Carimbos v2 válidos e schema desconhecido falha fechado', async () => {
  const repo = makeTempRepo('aegis-p1-ac4-');
  try {
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const sealPath = resolve(repo, '.harness/runtime/contract-verified.json');
    const reviewPath = resolve(repo, '.harness/runtime/contract-review.json');
    const data = baseSemanticContract();
    const semanticDigest = computeContractSemanticDigest(data);
    writeContractFixture(contractPath, data);

    await writeContractVerificationStamp({
      stampPath: sealPath, contractData: data, sourceRoots: ['src'], authorizedPaths: ['src/calc.ts', 'src/calc.test.ts'], repositoryRoot: repo,
    });
    const savedSeal = JSON.parse(readFileSync(sealPath, 'utf8'));
    assert.equal(savedSeal.schema, CONTRACT_STAMP_SCHEMA);
    assert.equal(savedSeal.contractSemanticDigest, semanticDigest);
    assert.equal(savedSeal.contractDigest, semanticDigest);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath: sealPath }).ok, true);

    await writeReviewStamp({ stampPath: reviewPath, contractData: data, verdict: 'PASS', repositoryRoot: repo });
    const savedReview = JSON.parse(readFileSync(reviewPath, 'utf8'));
    assert.equal(savedReview.schema, REVIEW_STAMP_SCHEMA);
    assert.equal(savedReview.contractSemanticDigest, semanticDigest);
    assert.equal(savedReview.contractDigest, semanticDigest);
    assert.equal(validateReviewStamp({ repositoryRoot: repo, contractPath, stampPath: reviewPath }).ok, true);

    // v2 sem contractSemanticDigest válido falha fechado
    writeFileSync(sealPath, `${JSON.stringify({ schema: CONTRACT_STAMP_SCHEMA, contractDigest: semanticDigest, sourceRoots: ['src'] })}\n`);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath: sealPath }).ok, false);

    // Schema de selo desconhecido é simplesmente inválido (sem caminho especial)
    writeFileSync(sealPath, `${JSON.stringify({
      schema: 'aegis.contract_verified.v1', contractDigest: semanticDigest, sourceRoots: ['src'], authorizedPaths: ['src/calc.ts'], scenarioIds: ['AC-1', 'AC-2'],
    }, null, 2)}\n`);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath: sealPath }).ok, false);

    // Continuidade de AC-* contra o selo v2 válido
    await writeContractVerificationStamp({
      stampPath: sealPath, contractData: data, sourceRoots: ['src'], authorizedPaths: ['src/calc.ts', 'src/calc.test.ts'], repositoryRoot: repo,
    });
    const sealedThree = cloneData(data);
    sealedThree.scenarios.push({ id: 'AC-3', kind: 'boundary', title: 'zero', given: 'valor zero', when: 'calculateTax é chamado', then: 'retorna 0' });
    await writeContractVerificationStamp({
      stampPath: sealPath, contractData: sealedThree, sourceRoots: ['src'], authorizedPaths: ['src/calc.ts', 'src/calc.test.ts'], repositoryRoot: repo,
    });
    writeContractFixture(contractPath, data);
    const continuityErrors = validateContractContinuity({ repositoryRoot: repo, contractPath, stampPath: sealPath });
    assert.ok(continuityErrors.some((e) => e.includes('AC-3')), 'continuidade deve proteger AC-* removido');
    writeContractFixture(contractPath, data);

    writeFileSync(reviewPath, `${JSON.stringify({ schema: 'aegis.contract_review_stamp.v1', verdict: 'PASS', contractDigest: semanticDigest }, null, 2)}\n`);
    const invalidReviewRes = validateReviewStamp({ repositoryRoot: repo, contractPath, stampPath: reviewPath });
    assert.equal(invalidReviewRes.ok, false);
    assert.equal(invalidReviewRes.status, 'INVALID');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: Diagnósticos granulares substituindo CONTRACT_INVALID genérico', () => {
  const repo = makeTempRepo('aegis-p1-ac5-');
  try {
    writeFileSync(resolve(repo, 'ARCHITECTURE.md'), '# Arquitetura\n## Regras\n- `NO-EVAL` [hard] [forbid: eval]: Proibido usar eval.\n');
    const mutate = (fn) => { const data = cloneData(baseSemanticContract()); fn(data); return data; };
    const cases = [
      ['missing-fields.md', { scope: ['Algo'] }, 'CONTRACT_INVALID'],
      ['insufficient-scenarios.md', mutate((d) => { d.scenarios = [d.scenarios[0]]; }), 'CONTRACT_INSUFFICIENT_SCENARIOS'],
      ['pending-marker.md', mutate((d) => { d.scope = [d.scope[0].replace('rejeitar valores negativos', 'TBD rejeitar negativos')]; }), 'CONTRACT_PENDING_MARKER'],
      ['outside-boundary.md', mutate((d) => { d.authorizedFiles[1].path = 'README.md'; }), 'CONTRACT_OUTSIDE_BOUNDARY'],
      ['generic-dir.md', mutate((d) => { d.authorizedFiles[1].path = 'src/'; }), 'CONTRACT_GENERIC_DIRECTORY'],
      ['empty-files.md', mutate((d) => { d.authorizedFiles = []; }), 'CONTRACT_EMPTY_FILES'],
      ['invalid-risk.md', mutate((d) => { d.risk = 'critico'; }), 'CONTRACT_INVALID_RISK'],
      ['arch-violation.md', mutate((d) => { d.scope = [d.scope[0].replace('rejeitar valores negativos', 'usar eval para calcular')]; }), 'CONTRACT_ARCHITECTURE_VIOLATION'],
    ];

    for (const [filename, data, expectedCode] of cases) {
      const filePath = resolve(repo, '.harness/runtime', filename);
      writeContractFixture(filePath, data);
      const verified = verifyContract({ repositoryRoot: repo, contractPath: filePath });
      assert.equal(verified.ok, false, `${filename} deveria falhar`);
      const outcome = buildVerifyContractOutcome({ result: verified, dryRun: true });
      assert.equal(outcome.code, expectedCode, `${filename}: esperado ${expectedCode}, veio ${outcome.code}`);
      assert.ok(CONTRACT_ERROR_CATALOG.has(expectedCode));
      const matched = outcome.diagnostics.find((d) => d.code === expectedCode);
      assert.ok(matched && matched.message.length > 0 && matched.action.length > 0);
      assert.ok(typeof outcome.fixHint === 'string' && outcome.fixHint.length > 0);
    }
    const humanSealHint = buildVerifyContractOutcome({ result: { ok: false, errors: ['blocked'] }, code: 'HUMAN_SEAL_REQUIRED' }).fixHint ?? '';
    assert.equal(humanSealHint.split('peça ao humano').length - 1, 1, `HUMAN_SEAL_REQUIRED não deve repetir instrução: ${humanSealHint}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-6: Discovery UNKNOWN e INCOMPLETE com próxima ação acionável refletida no brief', () => {
  const unknownAssessment = buildDiscoveryAssessment({
    discovery: { status: 'OK', ignoredEntries: [] },
    discoveryCtx: { lexicalSilence: true, hasStrongMatch: false, partialCoverage: false, uncoveredTerms: [] },
    excerptedPaths: [],
    candidateDetails: [{ path: 'src/calc.ts', role: 'considered', score: 2, anchors: ['topography'] }],
    topography: { 'src/calc.ts': ['calculateTax'] },
  });
  assert.equal(unknownAssessment.status, 'UNKNOWN');
  assert.equal(unknownAssessment.nextAction?.kind, 'narrow_discovery');
  assert.ok(unknownAssessment.nextAction?.command.includes('--files src/calc.ts'));
  assert.ok(unknownAssessment.nextAction?.hint.includes('src/calc.ts'));

  const incompleteAssessment = buildDiscoveryAssessment({
    discovery: { status: 'OK', ignoredEntries: [{ path: 'src/big.ts', reason: 'FILE_LIMIT_REACHED' }] },
    discoveryCtx: { lexicalSilence: false, hasStrongMatch: true, partialCoverage: true, uncoveredTerms: ['billing'] },
    excerptedPaths: ['src/calc.ts'],
    candidateDetails: [
      { path: 'src/calc.ts', role: 'selected', score: 10, anchors: ['calc'] },
      { path: 'src/billing.ts', role: 'next', score: 5, anchors: ['billing'] },
    ],
  });
  assert.equal(incompleteAssessment.status, 'INCOMPLETE');
  assert.equal(incompleteAssessment.nextAction?.kind, 'expand_coverage');
  assert.ok(incompleteAssessment.nextAction?.command.includes('--files src/billing.ts'));
  assert.ok(incompleteAssessment.nextAction?.hint.includes('src/billing.ts'));

  const candidatesAssessment = buildDiscoveryAssessment({
    discovery: { status: 'OK', ignoredEntries: [] },
    discoveryCtx: { lexicalSilence: false, hasStrongMatch: true, partialCoverage: false, uncoveredTerms: [] },
    excerptedPaths: ['src/calc.ts'],
    candidateDetails: [{ path: 'src/calc.ts', role: 'selected', score: 10, anchors: ['calc'] }],
  });
  assert.equal(candidatesAssessment.status, 'CANDIDATES');
  assert.equal(candidatesAssessment.nextAction, null);

  const notApplicableAssessment = buildDiscoveryAssessment({
    discovery: { status: 'EMPTY_SOURCE', ignoredEntries: [] },
    discoveryCtx: { lexicalSilence: false, hasStrongMatch: false, partialCoverage: false, uncoveredTerms: [] },
    excerptedPaths: [],
  });
  assert.equal(notApplicableAssessment.status, 'NOT_APPLICABLE');
  assert.equal(notApplicableAssessment.nextAction, null);

  const repo = makeTempRepo('aegis-p1-ac6-');
  try {
    const filler = '// '.padEnd(8500, 'x');
    writeFileSync(resolve(repo, 'src/alpha.ts'), `export function runAlpha() { return 1; }\n${filler}\n`);
    writeFileSync(resolve(repo, 'src/beta.ts'), `export function runBeta() { return 2; }\n${filler}\n`);
    writeFileSync(resolve(repo, 'src/gamma.ts'), `export function runGamma() { return 3; }\n${filler}\n`);
    writeFileSync(resolve(repo, 'src/delta.ts'), `export function runDelta() { return 4; }\n${filler}\n`);
    const brief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Corrigir integracao inexistente com modulo zzzzz_unknown_feature',
      workspaceObservation: observeWorkspace(repo),
    });
    assert.equal(brief.discovery.status, 'UNKNOWN');
    assert.ok(brief.discovery.nextAction && brief.discovery.nextAction.kind === 'narrow_discovery');
    const md = renderBriefMarkdown(brief);
    assert.ok(md.includes('**Próxima ação de discovery:**'));
    assert.ok(md.includes('--files'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
