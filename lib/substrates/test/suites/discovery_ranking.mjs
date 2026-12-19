import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { buildDemandBrief } from '../../../lib/brief_renderer.mjs';
import { observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { initGitRepo, rootDir } from '../_helpers.mjs';

function createRankingRepo(prefix) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  const padding = Array.from({ length: 120 }, (_, index) => `// preenchimento neutro ${index} ${'x'.repeat(30)}`).join('\n');
  writeFileSync(resolve(repo, 'src/target_verify.mjs'), `${padding}\nexport function verifyPendingMarker(line) { return line.includes('TODO'); }\n`);
  writeFileSync(resolve(repo, 'src/noise_generic.mjs'), `// arquivo caminho contexto real string diff test parser runner output count merge\n${padding}\nexport function genericNoise() { return 'arquivo caminho contexto string diff test parser runner'; }\n`);
  writeFileSync(resolve(repo, 'src/discovery_lexicon.mjs'), "export const discoverySynonyms = new Map(Object.entries({ verificador: ['verify', 'verifier'], pendencia: ['pending'] }));\n");
  writeFileSync(resolve(repo, 'src/app.mjs'), 'export function run() { try { work(); } catch (error) {} }\n');
  initGitRepo(repo);
  return repo;
}

test('AC-1: ranking lexical prioriza arquivo correto e reduz ruído', () => {
  const repo = createRankingRepo('aegis-ranking-ac1-');
  try {
    const observation = observeWorkspace(repo);
    for (const intent of [
      'O verificador do contrato está reclamando falsamente de pendência quando o texto usa a palavra todo em português',
      'The contract verifier is falsely reporting pending when text uses todo',
    ]) {
      const brief = buildDemandBrief({ repositoryRoot: repo, intent, workspaceObservation: observation });
      assert.ok(brief.coverage.excerptedPaths.includes('src/target_verify.mjs'), `alvo ausente para: ${intent}`);
      assert.equal(brief.coverage.excerptedPaths.includes('src/noise_generic.mjs'), false, `distrator genérico selecionado: ${intent}`);
      assert.equal(brief.coverage.excerptedPaths.includes('src/discovery_lexicon.mjs'), false);
      assert.equal(brief.sourceEvidence.some((entry) => entry.path === 'src/noise_generic.mjs'), false);
      const repeated = buildDemandBrief({ repositoryRoot: repo, intent, workspaceObservation: observation });
      assert.deepEqual(repeated.coverage.excerptedPaths, brief.coverage.excerptedPaths, 'ranking deve ser determinístico');
      assert.deepEqual(repeated.sourceEvidence, brief.sourceEvidence, 'evidência deve ser determinística');
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: silêncio e scan preservados; léxico fora da evidência', () => {
  const repo = createRankingRepo('aegis-ranking-ac2-');
  try {
    const observation = observeWorkspace(repo);
    const vague = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Auditoria geral de desempenho e consumo de memória na inicialização',
      workspaceObservation: observation,
    });
    assert.deepEqual(vague.coverage.excerptedPaths, []);
    assert.deepEqual(vague.sourceEvidence, []);
    assert.equal(vague.coverage.excerptedPaths.includes('src/discovery_lexicon.mjs'), false);

    const scan = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Revisar todos os catch vazios existentes no código',
      workspaceObservation: observation,
    });
    assert.ok((scan.structuralScans ?? []).some((item) => item.id === 'empty_catch'));
    assert.equal(scan.coverage.excerptedPaths.includes('src/discovery_lexicon.mjs'), false);
    assert.equal(scan.sourceEvidence.some((entry) => entry.path === 'src/discovery_lexicon.mjs'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: benchmark holdout não regride e melhora sobre o baseline', () => {
  const result = spawnSync(process.execPath, [resolve(rootDir, 'benchmarks/discovery/holdout_aegis.mjs'), '--json'], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const metrics = JSON.parse(result.stdout);
  assert.ok(metrics.hitAnyTop >= 5, `Hit@Top regrediu: ${metrics.hitAnyTop}`);
  assert.ok(metrics.hitAllTop >= 3, `Exact regrediu: ${metrics.hitAllTop}`);
  assert.ok(metrics.meanPrec >= 0.45, `Precisão regrediu: ${metrics.meanPrec}`);
  assert.ok(metrics.meanRec >= 0.45, `Recall regrediu: ${metrics.meanRec}`);
  assert.ok(metrics.wastedRate <= 0.45, `Waste regrediu: ${metrics.wastedRate}`);
  assert.equal(metrics.silenceOk, metrics.silenceTotal);
  assert.equal(metrics.scanOk, metrics.scanTotal);
  assert.equal(metrics.silenceNoiseBytes, 0);
});
