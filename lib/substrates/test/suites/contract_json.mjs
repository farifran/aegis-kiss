import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { evaluateGuardPath } from '../../../lib/path_guard.mjs';
import { parseContractJson, renderContractMarkdown } from '../../../lib/contract_json.mjs';
import {
  buildVerifyContractOutcome,
  computeContractSemanticDigest,
  extractAuthorizedPaths,
  extractContractSemantics,
  readSafeContractText,
  validateContractStamp,
  verifyContractMarkdown,
} from '../../../lib/contract_verifier.mjs';
import { deriveTrustState } from '../../../lib/trust_state.mjs';
import { CONTRACT_STAMP_SCHEMA } from '../../../lib/protocol_manifest.mjs';
import { humanEnvFor, initGitRepo, runAegisCli, sealContractInTest } from '../_helpers.mjs';

const corpus = JSON.parse(readFileSync(resolve(import.meta.dirname, '../fixtures/contract_parity.json'), 'utf8'));
const caseById = new Map(corpus.cases.map((entry) => [entry.id, entry]));
const baseFiles = caseById.get('positive-basic-pt').files;
const baseSemantics = caseById.get('positive-basic-pt').expected.semantics;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeRepo(prefix, { files = baseFiles, architecture = null } = {}) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  for (const [relPath, content] of Object.entries(files)) {
    mkdirSync(dirname(resolve(repo, relPath)), { recursive: true });
    writeFileSync(resolve(repo, relPath), content);
  }
  if (typeof architecture === 'string') writeFileSync(resolve(repo, 'ARCHITECTURE.md'), architecture);
  initGitRepo(repo);
  return repo;
}

function writeContractJson(repo, data) {
  const target = resolve(repo, '.harness/runtime/contract.json');
  writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`);
  return target;
}

function verifyJsonData(repo, data) {
  writeContractJson(repo, data);
  return verifyContractMarkdown({ repositoryRoot: repo, contractPath: resolve(repo, '.harness/runtime/contract.md') });
}

function projectOutcome(result) {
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
  };
}

function assertJsonFailure(repo, data, expectedCode, expectedPointer) {
  const result = verifyJsonData(repo, data);
  const outcome = buildVerifyContractOutcome({ result, dryRun: true });
  assert.equal(result.ok, false, `caso deveria falhar (${expectedCode} ${expectedPointer})`);
  assert.equal(outcome.code, expectedCode);
  assert.equal(typeof outcome.fixHint, 'string');
  assert.ok(outcome.fixHint.length > 0, 'fixHint deve ser acionável');
  const primary = (result.diagnostics ?? []).find((diagnostic) => diagnostic.code === expectedCode) ?? result.diagnostics?.[0];
  assert.ok(primary, 'diagnóstico ausente');
  assert.equal(primary.evidence?.field, expectedPointer, `pointer divergente: ${JSON.stringify(primary)}`);
  assert.ok(primary.message.includes(expectedPointer), `mensagem deve conter o pointer ${expectedPointer}: ${primary.message}`);
  return { result, outcome, primary };
}

test('AC-1: contrato JSON válido converge com o oráculo Markdown', () => {
  const parityIds = [
    'positive-basic-pt',
    'positive-cosmetic-equivalent',
    'positive-new-file',
    'positive-new-file-existing-warning',
    'risk-declared-high',
    'risk-inferred-high-fanout',
  ];
  for (const id of parityIds) {
    const caseDef = caseById.get(id);
    assert.ok(caseDef, `caso ausente no corpus: ${id}`);
    const repo = makeRepo('aegis-contract-json-ac1-', { files: caseDef.files, architecture: caseDef.architecture ?? null });
    try {
      const result = verifyJsonData(repo, caseDef.expected.semantics);
      assert.equal(result.contractSource, 'json');
      const projected = projectOutcome(result);
      assert.deepEqual(projected.outcome, caseDef.expected.outcome, `paridade divergente no caso ${id}`);
      assert.equal(result.contractSemanticDigest, caseDef.expected.semanticDigest, `digest divergente em ${id}`);
      assert.deepEqual(extractContractSemantics(result.contractText), caseDef.expected.semantics, `semântica divergente em ${id}`);
      const parsedAgain = parseContractJson(`${JSON.stringify(caseDef.expected.semantics, null, 2)}\n`);
      assert.equal(parsedAgain.ok, true);
      const rendered = renderContractMarkdown(parsedAgain.data);
      assert.equal(rendered.markdown, result.contractText, `render divergente em ${id}`);
      assert.deepEqual(renderContractMarkdown(parsedAgain.data), rendered, `render não determinístico em ${id}`);
      assert.ok(rendered.linePointers.length > 0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test('AC-2: validação estrita do JSON com erro por campo', () => {
  const structuralCases = [
    ['{bad', 'CONTRACT_INVALID', '/'],
    [JSON.stringify({ ...baseSemantics, schema: 'outro' }), 'CONTRACT_INVALID', '/schema'],
    [JSON.stringify({ ...baseSemantics, scope: 'nao-e-lista' }), 'CONTRACT_INVALID', '/scope'],
    [JSON.stringify({ ...baseSemantics, authorizedPaths: ['src/calc.ts'] }), 'CONTRACT_INVALID', '/authorizedPaths'],
    [JSON.stringify({ ...baseSemantics, authorizedFiles: [] }), 'CONTRACT_EMPTY_FILES', '/authorizedFiles'],
    [JSON.stringify({ ...baseSemantics, risk: 'critico' }), 'CONTRACT_INVALID_RISK', '/risk'],
    [JSON.stringify({ ...baseSemantics, scenarios: [baseSemantics.scenarios[0]] }), 'CONTRACT_INSUFFICIENT_SCENARIOS', '/scenarios'],
    [JSON.stringify({ ...baseSemantics, scenarios: [baseSemantics.scenarios[0], { ...baseSemantics.scenarios[1], id: 'AC-1' }] }), 'CONTRACT_MISSING_SCENARIO_IDS', '/scenarios/1/id'],
    [JSON.stringify({ ...baseSemantics, scenarios: [baseSemantics.scenarios[0], { ...baseSemantics.scenarios[1], then: 'a\nb' }] }), 'CONTRACT_INVALID', '/scenarios/1/then'],
  ];
  for (const [rawText, expectedCode, expectedPointer] of structuralCases) {
    const parsed = parseContractJson(rawText);
    assert.equal(parsed.ok, false, ` deveria rejeitar ${expectedPointer}`);
    const diagnostic = parsed.diagnostics.find((item) => item.code === expectedCode) ?? parsed.diagnostics[0];
    assert.equal(diagnostic.code, expectedCode);
    assert.equal(diagnostic.evidence?.field, expectedPointer);
    assert.ok(diagnostic.message.includes(expectedPointer), diagnostic.message);
    assert.ok(diagnostic.action.includes(expectedPointer), diagnostic.action);
  }
  const repo = makeRepo('aegis-contract-json-ac2-');
  try {
    assertJsonFailure(repo, { ...baseSemantics, authorizedFiles: [{ path: 'README.md', isNew: false }, ...baseSemantics.authorizedFiles.slice(1)] }, 'CONTRACT_OUTSIDE_BOUNDARY', '/authorizedFiles/0/path');
    assertJsonFailure(repo, { ...baseSemantics, authorizedFiles: [{ path: 'src/does_not_exist.ts', isNew: false }, ...baseSemantics.authorizedFiles.slice(1)] }, 'CONTRACT_MISSING_FILE_REF', '/authorizedFiles/0/path');
    assertJsonFailure(repo, { ...baseSemantics, scope: ['Atualizar `ghostSymbolFn` (`src/calc.ts`) para rejeitar valores negativos (100) na porta `http:8080`.'] }, 'CONTRACT_SYMBOL_NOT_FOUND', '/scope/0');
    assertJsonFailure(repo, { ...baseSemantics, decisions: ['TBD resolver depois'] }, 'CONTRACT_PENDING_MARKER', '/decisions/0');
    assertJsonFailure(repo, { ...baseSemantics, risk: 'critico' }, 'CONTRACT_INVALID_RISK', '/risk');

    const archRepo = makeRepo('aegis-contract-json-ac2-arch-', { architecture: '# Arquitetura\n## Regras\n- `NO-EVAL` [hard] [forbid: eval]: Proibido usar eval.\n' });
    try {
      const archRes = verifyJsonData(archRepo, { ...baseSemantics, scope: ['Ajustar calculateTax em src/calc.ts para usar eval e rejeitar valores negativos (100) na porta http:8080.'] });
      assert.equal(archRes.ok, false);
      const archOutcome = buildVerifyContractOutcome({ result: archRes, dryRun: true });
      assert.equal(archOutcome.code, 'CONTRACT_ARCHITECTURE_VIOLATION');
      const archDiag = archRes.diagnostics.find((item) => item.code === 'CONTRACT_ARCHITECTURE_VIOLATION');
      assert.equal(archDiag?.evidence?.field, '/scope/0');
    } finally {
      rmSync(archRepo, { recursive: true, force: true });
    }
    assert.equal(existsSync(resolve(repo, '.harness/runtime/contract-verified.json')), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: precedência e integração do JSON canônico', async () => {
  const repo = makeRepo('aegis-contract-json-ac3-');
  try {
    writeContractJson(repo, baseSemantics);
    const env = humanEnvFor(repo);
    const dry = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(dry.status, 0, dry.stderr);
    const dryPayload = JSON.parse(dry.stdout);
    assert.equal(dryPayload.ok, true);
    assert.equal(dryPayload.code, 'CONTRACT_DRY_RUN_PASS');
    const renderedPath = resolve(repo, '.harness/runtime/contract.md');
    const stampPath = resolve(repo, '.harness/runtime/contract-verified.json');
    assert.equal(readFileSync(renderedPath, 'utf8'), renderContractMarkdown(baseSemantics).markdown);
    assert.equal(existsSync(stampPath), false, '--dry-run não pode gravar selo');

    writeFileSync(renderedPath, '# contract.md divergente\n## Escopo\n- nada\n');
    const dry2 = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(dry2.status, 0, dry2.stderr);
    assert.equal(readFileSync(renderedPath, 'utf8'), renderContractMarkdown(baseSemantics).markdown, 'JSON deve prevalecer e regravar o render');

    const sealed = await sealContractInTest(repo, { env });
    assert.equal(sealed.status, 0, sealed.stderr);
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    assert.equal(stamp.schema, CONTRACT_STAMP_SCHEMA);
    const expectedDigest = caseById.get('positive-basic-pt').expected.semanticDigest;
    assert.equal(stamp.contractSemanticDigest, expectedDigest);
    assert.deepEqual(stamp.authorizedPaths, ['src/calc.test.ts', 'src/calc.ts']);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath: renderedPath, stampPath }).ok, true);
    assert.equal(readSafeContractText(renderedPath, { repositoryRoot: repo }).source, 'json');

    const trust = deriveTrustState({ repositoryRoot: repo, mode: 'guard' });
    assert.ok(trust.allowedWrites.includes('.harness/runtime/contract.json'));
    assert.equal(trust.allowedWrites.includes('.harness/runtime/contract.md'), false, 'contract.md render é somente leitura no padrão JSON');
    assert.ok(trust.allowedWrites.includes('.harness/runtime/decision.json'));
    assert.ok(trust.allowedWrites.includes('src/calc.ts'));
    const guardAllowed = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: 'src/calc.ts',
      contractPath: renderedPath,
      contractVerifiedPath: stampPath,
    });
    assert.equal(guardAllowed.allowed, true, JSON.stringify(guardAllowed));
    const draftAllowed = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: '.harness/runtime/contract.json',
      contractPath: renderedPath,
      contractVerifiedPath: stampPath,
    });
    assert.equal(draftAllowed.allowed, true, JSON.stringify(draftAllowed));

    writeFileSync(resolve(repo, '.harness/runtime/contract.json'), '{bad json');
    const badJson = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.notEqual(badJson.status, 0);
    const badPayload = JSON.parse(badJson.stdout);
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.diagnostics[0]?.evidence?.field, '/');

    const legacyRepo = makeRepo('aegis-contract-json-ac3-legacy-');
    try {
      writeContractJson(legacyRepo, baseSemantics);
      const legacyJson = JSON.stringify(baseSemantics);
      assert.ok(legacyJson.includes('AC-1'));
      rmSync(resolve(legacyRepo, '.harness/runtime/contract.json'), { force: true });
      const legacyCase = caseById.get('positive-basic-pt');
      writeFileSync(resolve(legacyRepo, '.harness/runtime/contract.md'), legacyCase.contract);
      const legacyRes = verifyContractMarkdown({ repositoryRoot: legacyRepo, contractPath: resolve(legacyRepo, '.harness/runtime/contract.md') });
      assert.equal(legacyRes.ok, true);
      assert.equal(legacyRes.contractSource, 'markdown');
    } finally {
      rmSync(legacyRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: render somente leitura, determinismo e rejeição de campos derivados', () => {
  const reordered = clone(baseSemantics);
  reordered.authorizedFiles = [...reordered.authorizedFiles].reverse();
  reordered.outOfScope = [...reordered.outOfScope].reverse();
  reordered.scenarios = [...reordered.scenarios].reverse();
  const first = parseContractJson(`${JSON.stringify(baseSemantics, null, 2)}\n`);
  const second = parseContractJson(`${JSON.stringify(reordered, null, 2)}\n`);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(renderContractMarkdown(first.data).markdown, renderContractMarkdown(second.data).markdown, 'ordem de listas não pode alterar o render');
  assert.equal(computeContractSemanticDigest(renderContractMarkdown(first.data).markdown), caseById.get('positive-basic-pt').expected.semanticDigest);

  const repo = makeRepo('aegis-contract-json-ac4-');
  try {
    writeContractJson(repo, baseSemantics);
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const before = verifyContractMarkdown({ repositoryRoot: repo, contractPath });
    assert.equal(before.ok, true);
    const digest = before.contractSemanticDigest;
    const rendered = renderContractMarkdown(first.data).markdown;
    const env = humanEnvFor(repo);
    const dry = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(readFileSync(contractPath, 'utf8'), rendered);
    writeFileSync(contractPath, '## Escopo\n- contrato manual divergente\n');
    const read = readSafeContractText(contractPath, { repositoryRoot: repo });
    assert.equal(read.status, 'OK');
    assert.equal(read.source, 'json');
    assert.equal(read.text, rendered);
    const after = verifyContractMarkdown({ repositoryRoot: repo, contractPath });
    assert.equal(after.ok, true);
    assert.equal(after.contractSemanticDigest, digest);
    assert.equal(extractContractSemantics(read.text).scope[0], caseById.get('positive-basic-pt').expected.semantics.scope[0]);

    for (const extra of [
      { ...baseSemantics, contractSemanticDigest: 'abc' },
      { ...baseSemantics, authorizedPaths: ['src/calc.ts'] },
      { ...baseSemantics, authorizedFiles: [{ path: 'src/calc.ts', isNew: false, mode: '644' }, ...baseSemantics.authorizedFiles.slice(1)] },
      { ...baseSemantics, scenarios: [{ ...baseSemantics.scenarios[0], extra: true }, baseSemantics.scenarios[1]] },
    ]) {
      const parsed = parseContractJson(JSON.stringify(extra));
      assert.equal(parsed.ok, false, JSON.stringify(extra));
      assert.equal(parsed.diagnostics[0]?.code, 'CONTRACT_INVALID');
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: A1 charset/normalização de caminhos, A13 [novo] adjacente e A8 índice original de decisions', () => {
  const filesMd = (lines) => ['## Arquivos', ...lines].join('\n');

  // A1: charset largo (@+~%()[] e Unicode) não trunca; ./, // e \ normalizam.
  assert.deepEqual(
    extractAuthorizedPaths(filesMd(['- `src/café+foo@bar~baz%20(qux)[id].ts`', '- src/(group)/[id]/page.tsx']), ['src']),
    { authorizedPaths: ['src/(group)/[id]/page.tsx', 'src/café+foo@bar~baz%20(qux)[id].ts'], newPaths: [] },
  );
  assert.deepEqual(
    extractAuthorizedPaths(filesMd(['- ./src//a.ts', '- src\\b.ts', '- .\\src\\c.ts', '- src/sub/../d.ts']), ['src']).authorizedPaths,
    ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'],
  );
  // A1 fail-closed: token entre crases vale inteiro e prefixo colado não casa subcaminho.
  assert.deepEqual(
    extractAuthorizedPaths(filesMd(['- `src/foo$bar.ts`', '- src/foo$bar.ts', '- ésrc/evil.ts', '- @src/evil.ts', '- foo/src/evil.ts', '- src/ok.ts']), ['src']).authorizedPaths,
    ['src/ok.ts'],
  );

  // A13: marcador só marca o caminho adjacente, nunca a linha inteira.
  const adjacency = extractAuthorizedPaths(filesMd([
    '- src/a.ts [novo] e src/b.ts',
    '- src/c.ts — o novo arquivo virá depois',
    '- novo arquivo: src/d.ts',
    '- src/e.ts[novo]',
  ]), ['src']);
  assert.deepEqual(adjacency.newPaths, ['src/a.ts', 'src/d.ts', 'src/e.ts']);
  assert.deepEqual(
    extractContractSemantics(filesMd(['- src/a.ts [novo] e src/b.ts'])).authorizedFiles,
    [{ path: 'src/a.ts', isNew: true }, { path: 'src/b.ts', isNew: false }],
  );

  // A1/A13 na verificação completa: ref com charset largo resolve inteira e
  // [novo] distante não isenta arquivo inexistente citado no escopo.
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-a1a13-'));
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repo, 'src/café+foo.ts'), 'export const café = 1;\n');
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const contract = (scopeLine) => [
      '## Escopo', scopeLine, '', '## Arquivos', '- `src/café+foo.ts`', '',
      '## Casos de prova', '### AC-1', '- Dado: x', '- Quando: y', '- Então: z',
      '### AC-2', '- Dado: x', '- Quando: y', '- Então: z', '',
    ].join('\n');
    writeFileSync(contractPath, contract('- Ajustar `src/café+foo.ts` e criar depois um novo arquivo qualquer.'));
    assert.equal(verifyContractMarkdown({ repositoryRoot: repo, contractPath }).ok, true);
    writeFileSync(contractPath, contract('- Citar `src/ausente.ts` e criar depois um novo arquivo qualquer.'));
    const distant = verifyContractMarkdown({ repositoryRoot: repo, contractPath });
    assert.equal(distant.ok, false);
    assert.ok(distant.diagnostics.some((d) => d.code === 'CONTRACT_MISSING_FILE_REF' && d.message.includes('src/ausente.ts')));
    writeFileSync(contractPath, contract('- Citar `src/foo$bar.ts`.'));
    const invalid = verifyContractMarkdown({ repositoryRoot: repo, contractPath });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.diagnostics.some((d) => d.code === 'CONTRACT_INVALID' && d.message.includes('src/foo$bar.ts')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  // A8: item inválido filtrado não desloca o ponteiro da decisão seguinte.
  const parsed = parseContractJson(JSON.stringify({
    ...clone(baseSemantics),
    decisions: [42, 'Manter zero dependências.', 'Risco: alto'],
  }));
  assert.equal(parsed.ok, false);
  const pointers = parsed.diagnostics.map((d) => d.evidence?.field);
  assert.ok(pointers.includes('/decisions/0'), JSON.stringify(pointers));
  assert.ok(pointers.includes('/decisions/2'), JSON.stringify(pointers));
  assert.equal(pointers.includes('/decisions/1'), false);
});
