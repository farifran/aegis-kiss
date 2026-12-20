import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import {
  buildVerifyContractOutcome,
  computeContractDigest,
  computeContractSemanticDigest,
  extractContractSemantics,
  validateContractContinuity,
  validateContractStamp,
  validateReviewStamp,
  verifyContractMarkdown,
  writeContractVerificationStamp,
  writeReviewStamp,
} from '../../../lib/contract_verifier.mjs';
import { buildDiscoveryAssessment } from '../../../lib/discovery_assessment.mjs';
import {
  CONTRACT_ERROR_CATALOG,
  CONTRACT_SECTIONS,
  CONTRACT_SEMANTICS_SCHEMA,
  CONTRACT_STAMP_SCHEMA,
  LEGACY_CONTRACT_STAMP_SCHEMA,
  LEGACY_REVIEW_STAMP_SCHEMA,
  REVIEW_STAMP_SCHEMA,
  buildContractSkeletonTemplate,
} from '../../../lib/protocol_manifest.mjs';
import { observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { initGitRepo } from '../_helpers.mjs';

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
  return [
    '# Contrato',
    '',
    '## Escopo',
    '- Ajustar `calculateTax` em `src/calc.ts` para rejeitar valores negativos (100) na porta `http:8080`.',
    '',
    '## Arquivos',
    '- `src/calc.ts`',
    '- `src/calc.test.ts`',
    '',
    '## Fora do escopo',
    '- `src/billing.ts`',
    '- Documentação externa',
    '',
    '## Decisões',
    '- Risco: normal',
    '- Manter zero dependências externas.',
    '',
    '## Casos de prova',
    '### AC-1: valor positivo',
    '- Dado: valor positivo finito',
    '- Quando: calculateTax é chamado',
    '- Então: retorna 10% do valor',
    '### AC-2: valor negativo',
    '- Dado: valor negativo ou NaN',
    '- Quando: calculateTax é chamado',
    '- Então: retorna 0',
    '',
  ].join('\n');
}

function makeCosmeticVariant() {
  return [
    '<!-- comentário no topo -->',
    '# Contrato',
    '',
    '',
    '## Escopo   ',
    '* Ajustar **calculateTax** em `src/calc.ts:L1-L4` para rejeitar valores negativos (100) na porta `http:8080`.   ',
    '<!-- comentário inline -->',
    '',
    '## Arquivos',
    '* `src/calc.test.ts` (`L1-L1`)',
    '* `src/calc.ts:L1-L4`',
    '',
    '## Fora do escopo',
    '* Documentação externa',
    '* `src/billing.ts`',
    '',
    '## Decisões',
    '* **Risco:** normal',
    '* Manter zero dependências externas.',
    '',
    '## Casos de prova',
    '### AC-2: valor negativo',
    '* **Dado:** valor negativo ou NaN',
    '* **Quando:** calculateTax é chamado',
    '* **Então:** retorna 0',
    '### AC-1: valor positivo',
    '* **Dado:** valor positivo finito',
    '* **Quando:** calculateTax é chamado',
    '* **Então:** retorna 10% do valor',
    '<!-- comentário final\nmulti-linha -->',
    '',
  ].join('\r\n');
}

function writeAndCheckContract(repo, filename, lines) {
  const filePath = resolve(repo, '.harness/runtime', filename);
  writeFileSync(filePath, `${lines.join('\n')}\n`);
  const verified = verifyContractMarkdown({ repositoryRoot: repo, contractPath: filePath });
  return { verified, outcome: buildVerifyContractOutcome({ result: verified, dryRun: true }) };
}

test('AC-1: Brief injeta esqueleto JSON padrão; esqueleto Markdown legado segue verificável', () => {
  const repo = makeTempRepo('aegis-p1-ac1-');
  try {
    const template = buildContractSkeletonTemplate();
    assert.ok(template.includes(`## ${CONTRACT_SECTIONS.scope.title}`));
    assert.ok(template.includes(`## ${CONTRACT_SECTIONS.files.title}`));
    assert.ok(template.includes(`## ${CONTRACT_SECTIONS.decisions.title}`));
    assert.ok(template.includes(`## ${CONTRACT_SECTIONS.cases.title}`));

    const briefWithoutContract = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Ajustar calculateTax em src/calc.ts',
      workspaceObservation: observeWorkspace(repo),
    });
    assert.equal(briefWithoutContract.hasActiveContract, false);
    const mdWithoutContract = renderBriefMarkdown(briefWithoutContract);
    assert.ok(mdWithoutContract.includes('## Esqueleto mínimo do contrato (`.harness/runtime/decision.json`, padrão JSON)'));
    assert.ok(mdWithoutContract.includes('"authorizedFiles"'));
    assert.equal(mdWithoutContract.includes(template), false, 'brief não deve instruir o esqueleto Markdown legado');
    assert.ok(mdWithoutContract.length < 4000, `brief compacto esperado (<4000), veio ${mdWithoutContract.length}`);

    const footerIdx = mdWithoutContract.indexOf('**Próximo passo:**');
    const skeletonIdx = mdWithoutContract.indexOf('## Esqueleto mínimo do contrato (`.harness/runtime/decision.json`, padrão JSON)');
    assert.ok(footerIdx > 0 && skeletonIdx > footerIdx, 'esqueleto deve aparecer após **Próximo passo:**');

    const filledContractPath = resolve(repo, '.harness/runtime/contract.md');
    writeFileSync(filledContractPath, `${template.replace('<caminho>', 'src/calc.ts')}\n`);
    const verified = verifyContractMarkdown({ repositoryRoot: repo, contractPath: filledContractPath });
    assert.equal(verified.ok, true, `esqueleto preenchido deveria passar: ${JSON.stringify(verified.errors)}`);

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

test('AC-2: Remoção de validação de faixas de linha mantendo arquivo e símbolo no arquivo inteiro', () => {
  const repo = makeTempRepo('aegis-p1-ac2-');
  const minimalCases = [
    '## Casos de prova',
    '### AC-1: caso 1',
    '- Dado: a',
    '- Quando: b',
    '- Então: c',
    '### AC-2: caso 2',
    '- Dado: d',
    '- Quando: e',
    '- Então: f',
  ];
  try {
    const valid = writeAndCheckContract(repo, 'valid-line-free.md', [
      '# Contrato sem linhas',
      '## Escopo',
      '- Atualizar `calculateTax` (`src/calc.ts`) e ignorar sufixo legado `src/calc.ts:L9999` ou `src/calc.ts:L50-L999`.',
      '## Arquivos',
      '- `src/calc.ts`',
      '## Fora do escopo',
      '- `src/never_created.ts` não deve falhar por estar fora do escopo.',
      ...minimalCases,
    ]);
    assert.equal(valid.verified.ok, true, `contrato válido sem linhas falhou: ${JSON.stringify(valid.verified.errors)}`);
    assert.equal(valid.verified.errors.some((e) => e.includes('Faixa de linhas inválida')), false);

    const badSymNoLine = writeAndCheckContract(repo, 'bad-symbol-noline.md', [
      '# Contrato símbolo inexistente sem linha',
      '## Escopo',
      '- Atualizar `missingSymbolFn` (`src/calc.ts`).',
      '## Arquivos',
      '- `src/calc.ts`',
      ...minimalCases,
    ]);
    assert.equal(badSymNoLine.verified.ok, false);
    assert.equal(badSymNoLine.outcome.code, 'CONTRACT_SYMBOL_NOT_FOUND');

    const badSymWithLine = writeAndCheckContract(repo, 'bad-symbol-line.md', [
      '# Contrato símbolo inexistente com linha',
      '## Escopo',
      '- Atualizar `ghostSymbolFn` (`src/calc.ts:L1-L2`).',
      '## Arquivos',
      '- `src/calc.ts`',
      ...minimalCases,
    ]);
    assert.equal(badSymWithLine.verified.ok, false);
    assert.equal(badSymWithLine.outcome.code, 'CONTRACT_SYMBOL_NOT_FOUND');

    const missingFile = writeAndCheckContract(repo, 'missing-file.md', [
      '# Contrato arquivo inexistente',
      '## Escopo',
      '- Alterar `src/does_not_exist.ts`.',
      '## Arquivos',
      '- `src/does_not_exist.ts`',
      ...minimalCases,
    ]);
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
    const sem = extractContractSemantics(/** @type {any} */ (input));
    assert.equal(sem.schema, CONTRACT_SEMANTICS_SCHEMA);
    assert.ok(Array.isArray(sem.scope) && Array.isArray(sem.authorizedFiles) && Array.isArray(sem.scenarios));
    assert.match(computeContractSemanticDigest(/** @type {any} */ (input)), /^[0-9a-f]{64}$/u);
  }
}

test('AC-3: Digest semântico canônico estável em edições cosméticas, sensível a semânticas e resiliente a fronteiras', async () => {
  const base = baseSemanticContract();
  const baseDigest = computeContractSemanticDigest(base);
  const cosmeticVariant = makeCosmeticVariant();
  assert.equal(computeContractDigest(base), baseDigest);
  assert.equal(computeContractSemanticDigest(cosmeticVariant), baseDigest);

  const semanticMutations = [
    ['scope', base.replace('rejeitar valores negativos', 'arredondar valores negativos')],
    ['numeric-parens', base.replace('(100)', '(200)')],
    ['port-number', base.replace('http:8080', 'http:9090')],
    ['file-path', base.replace('- `src/calc.test.ts`', '- `src/other.test.ts`')],
    ['file-new-flag', base.replace('- `src/calc.test.ts`', '- `src/calc.test.ts` [novo]')],
    ['out-of-scope', base.replace('- Documentação externa', '- Scripts de deploy')],
    ['risk', base.replace('- Risco: normal', '- Risco: alto')],
    ['decision', base.replace('Manter zero dependências externas.', 'Permitir cache em memória.')],
    ['scenario-id', base.replace('### AC-2: valor negativo', '### AC-9: valor negativo')],
    ['scenario-given', base.replace('valor negativo ou NaN', 'valor NaN ou Infinity')],
    ['scenario-when', base.replace('calculateTax é chamado', 'calculateTax recebe entrada')],
    ['scenario-then', base.replace('retorna 10% do valor', 'retorna 15% do valor')],
  ];
  for (const [label, mutated] of semanticMutations) {
    assert.notEqual(computeContractSemanticDigest(mutated), baseDigest, `Mutação "${label}" deveria alterar digest`);
  }
  assertSemanticFuzzInputs();

  const repo = makeTempRepo('aegis-p1-ac3-seal-');
  try {
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const stampPath = resolve(repo, '.harness/runtime/contract-verified.json');
    writeFileSync(contractPath, base);
    await writeContractVerificationStamp({
      stampPath, contractText: base, sourceRoots: ['src'], authorizedPaths: ['src/calc.ts', 'src/calc.test.ts'], repositoryRoot: repo,
    });
    writeFileSync(contractPath, cosmeticVariant);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath }).ok, true);

    writeFileSync(contractPath, base.replace('retorna 0', 'lança erro'));
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath }).ok, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: Carimbos v2 e falha fechada explícita em migração de v1', async () => {
  const repo = makeTempRepo('aegis-p1-ac4-');
  try {
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const sealPath = resolve(repo, '.harness/runtime/contract-verified.json');
    const reviewPath = resolve(repo, '.harness/runtime/contract-review.json');
    const contractText = baseSemanticContract();
    const semanticDigest = computeContractSemanticDigest(contractText);
    writeFileSync(contractPath, contractText);

    await writeContractVerificationStamp({
      stampPath: sealPath, contractText, sourceRoots: ['src'], authorizedPaths: ['src/calc.ts', 'src/calc.test.ts'], repositoryRoot: repo,
    });
    const savedSeal = JSON.parse(readFileSync(sealPath, 'utf8'));
    assert.equal(savedSeal.schema, CONTRACT_STAMP_SCHEMA);
    assert.equal(savedSeal.contractSemanticDigest, semanticDigest);
    assert.equal(savedSeal.contractDigest, semanticDigest);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath: sealPath }).ok, true);

    await writeReviewStamp({ stampPath: reviewPath, contractText, verdict: 'PASS', repositoryRoot: repo });
    const savedReview = JSON.parse(readFileSync(reviewPath, 'utf8'));
    assert.equal(savedReview.schema, REVIEW_STAMP_SCHEMA);
    assert.equal(savedReview.contractSemanticDigest, semanticDigest);
    assert.equal(savedReview.contractDigest, semanticDigest);
    assert.equal(validateReviewStamp({ repositoryRoot: repo, contractPath, stampPath: reviewPath }).ok, true);

    // v2 sem contractSemanticDigest válido falha fechado
    writeFileSync(sealPath, `${JSON.stringify({ schema: CONTRACT_STAMP_SCHEMA, contractDigest: semanticDigest, sourceRoots: ['src'] })}\n`);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath, stampPath: sealPath }).ok, false);

    // Carimbo v1 legado falha fechado com CONTRACT_STAMP_VERSION_MISMATCH e preserva continuidade de AC-*
    writeFileSync(sealPath, `${JSON.stringify({
      schema: LEGACY_CONTRACT_STAMP_SCHEMA, contractDigest: semanticDigest, sourceRoots: ['src'], authorizedPaths: ['src/calc.ts'], scenarioIds: ['AC-1', 'AC-2'],
    }, null, 2)}\n`);
    const v1SealRes = validateContractStamp({ repositoryRoot: repo, contractPath, stampPath: sealPath });
    assert.equal(v1SealRes.ok, false);
    assert.equal(v1SealRes.code, 'CONTRACT_STAMP_VERSION_MISMATCH');
    assert.ok(String(v1SealRes.reason).includes(LEGACY_CONTRACT_STAMP_SCHEMA) && String(v1SealRes.reason).includes(CONTRACT_STAMP_SCHEMA));

    writeFileSync(contractPath, contractText.replace('### AC-2: valor negativo', '### AC-9: valor negativo'));
    const continuityErrors = validateContractContinuity({ repositoryRoot: repo, contractPath, stampPath: sealPath });
    assert.ok(continuityErrors.some((e) => e.includes('AC-2')), 'continuidade deve proteger AC-* mesmo contra selo v1');
    writeFileSync(contractPath, contractText);

    writeFileSync(reviewPath, `${JSON.stringify({ schema: LEGACY_REVIEW_STAMP_SCHEMA, verdict: 'PASS', contractDigest: semanticDigest }, null, 2)}\n`);
    const v1ReviewRes = validateReviewStamp({ repositoryRoot: repo, contractPath, stampPath: reviewPath });
    assert.equal(v1ReviewRes.ok, false);
    assert.equal(v1ReviewRes.code, 'CONTRACT_STAMP_VERSION_MISMATCH');
    assert.ok(String(v1ReviewRes.reason).includes(LEGACY_REVIEW_STAMP_SCHEMA) && String(v1ReviewRes.reason).includes(REVIEW_STAMP_SCHEMA));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: Diagnósticos granulares substituindo CONTRACT_INVALID genérico', () => {
  const repo = makeTempRepo('aegis-p1-ac5-');
  try {
    writeFileSync(resolve(repo, 'ARCHITECTURE.md'), '# Arquitetura\n## Regras\n- `NO-EVAL` [hard] [forbid: eval]: Proibido usar eval.\n');
    const cases = [
      ['missing-section.md', '# Contrato\n## Escopo\n- Algo\n', 'CONTRACT_MISSING_SECTION'],
      ['insufficient-scenarios.md', '# Contrato\n## Escopo\n- Algo\n## Arquivos\n- `src/calc.ts`\n## Casos de prova\n### AC-1\n- Dado: a\n- Quando: b\n- Então: c\n', 'CONTRACT_INSUFFICIENT_SCENARIOS'],
      ['pending-marker.md', baseSemanticContract().replace('rejeitar valores negativos', 'TBD rejeitar negativos'), 'CONTRACT_PENDING_MARKER'],
      ['outside-boundary.md', baseSemanticContract().replace('- `src/calc.test.ts`', '- `README.md`'), 'CONTRACT_OUTSIDE_BOUNDARY'],
      ['generic-dir.md', baseSemanticContract().replace('- `src/calc.test.ts`', '- `src/`'), 'CONTRACT_GENERIC_DIRECTORY'],
      ['empty-files.md', baseSemanticContract().replace('- `src/calc.ts`\n- `src/calc.test.ts`', '- Nenhum caminho listado'), 'CONTRACT_EMPTY_FILES'],
      ['invalid-risk.md', baseSemanticContract().replace('- Risco: normal', '- Risco: critico'), 'CONTRACT_INVALID_RISK'],
      ['arch-violation.md', baseSemanticContract().replace('rejeitar valores negativos', 'usar eval para calcular'), 'CONTRACT_ARCHITECTURE_VIOLATION'],
    ];

    for (const [filename, content, expectedCode] of cases) {
      const filePath = resolve(repo, '.harness/runtime', filename);
      writeFileSync(filePath, content);
      const verified = verifyContractMarkdown({ repositoryRoot: repo, contractPath: filePath });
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
