import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { initGitRepo } from '../_helpers.mjs';

const LIMIT = 8_192;

function createBriefRepo(prefix, files) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  for (const [relPath, content] of Object.entries(files)) writeFileSync(resolve(repo, relPath), content);
  initGitRepo(repo);
  return repo;
}

function largeFeatureSource() {
  const filler = Array.from({ length: 500 }, (_, index) => `export function filler_${index}(value) { return value + ${index}; }`).join('\n');
  return [
    'export function runFeature(value) {',
    '  if (!Number.isFinite(value) || value < 0) return 0;',
    '  return value * 2;',
    '}',
    filler,
    '',
  ].join('\n');
}

function byteLength(markdown) {
  return Buffer.byteLength(markdown, 'utf8');
}

test('AC-1: brief grande é limitado a 8 KiB com truncamento explícito e determinístico', () => {
  const repo = createBriefRepo('aegis-brief-cap-ac1-', { 'src/feature.mjs': largeFeatureSource() });
  try {
    const observation = observeWorkspace(repo);
    const brief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Ajustar runFeature para rejeitar valores negativos',
      workspaceObservation: observation,
    });
    const first = renderBriefMarkdown(brief);
    const second = renderBriefMarkdown(brief);
    assert.ok(byteLength(first) <= LIMIT, `brief excedeu 8 KiB: ${byteLength(first)}`);
    assert.equal(second, first, 'truncamento deve ser determinístico');
    assert.ok(first.includes('Brief truncado (teto global de 8.192 B)'), 'marcador de truncamento ausente');
    assert.match(first, /(?:trecho\(s\)|linha\(s\))/u, 'aviso deve quantificar conteúdo omitido');
    assert.ok(first.includes('**Próximo passo:**'), 'rodapé deve ser preservado');
    assert.ok(first.includes('## Esqueleto mínimo do contrato (`.harness/runtime/decision.json`, padrão JSON)'), 'esqueleto JSON deve ser preservado');
    assert.equal((first.match(/```/gu) ?? []).length % 2, 0, 'fences Markdown devem permanecer balanceados');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: demanda excessiva é truncada sem quebrar o limite', () => {
  const repo = createBriefRepo('aegis-brief-cap-ac2-', { 'src/feature.mjs': largeFeatureSource() });
  try {
    const observation = observeWorkspace(repo);
    const brief = buildDemandBrief({
      repositoryRoot: repo,
      intent: `Ajustar runFeature para negativos ${'x'.repeat(12_000)}`,
      workspaceObservation: observation,
    });
    const markdown = renderBriefMarkdown(brief);
    assert.ok(byteLength(markdown) <= LIMIT, `brief excedeu 8 KiB: ${byteLength(markdown)}`);
    assert.ok(markdown.includes('Brief truncado (teto global de 8.192 B)'));
    assert.ok(markdown.includes('demanda limitada a 4 KiB'), 'aviso deve nomear o corte da demanda');
    assert.ok(markdown.includes('[... demanda truncada pelo teto global de 8.192 B ...]'));
    assert.ok(markdown.includes('**Próximo passo:**'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: brief pequeno permanece inalterado e seções opcionais são omitidas com aviso', () => {
  const repo = createBriefRepo('aegis-brief-cap-ac3-', { 'src/tiny.mjs': 'export function tinyValue() { return 1; }\n' });
  try {
    const observation = observeWorkspace(repo);
    const smallBrief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Ajustar tinyValue',
      workspaceObservation: observation,
    });
    const smallMarkdown = renderBriefMarkdown(smallBrief);
    assert.ok(byteLength(smallMarkdown) < LIMIT);
    assert.equal(smallMarkdown.includes('Brief truncado'), false, 'brief pequeno não deve ser truncado');
    assert.ok(smallMarkdown.includes('## 2. Cobertura'));
    assert.ok(smallMarkdown.includes('## 4. Trechos de código observados'));

    const hugeTopography = Object.fromEntries(
      Array.from({ length: 300 }, (_, index) => [`src/generated/file_${index}.ts`, ['alphaSymbol', 'betaSymbol']]),
    );
    const bigOptionalBrief = {
      ...smallBrief,
      topography: hugeTopography,
      sourceEvidence: [],
      hasActiveContract: true,
    };
    const rendered = renderBriefMarkdown(bigOptionalBrief);
    assert.ok(byteLength(rendered) <= LIMIT, `brief com topografia excedeu 8 KiB: ${byteLength(rendered)}`);
    assert.ok(rendered.includes('Brief truncado (teto global de 8.192 B)'));
    assert.ok(rendered.includes('seções omitidas:'));
    assert.ok(rendered.includes('topografia'));
    assert.ok(rendered.includes('**Próximo passo:**'));
    assert.equal(renderBriefMarkdown(bigOptionalBrief), rendered, 'omissão de seções deve ser determinística');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
