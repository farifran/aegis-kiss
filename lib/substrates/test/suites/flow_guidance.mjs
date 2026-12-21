import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { buildNextResponse } from '../../../lib/flow_control.mjs';
import { writeInitArtifacts } from '../../../lib/project_onboarding.mjs';
import { observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { initGitRepo } from '../_helpers.mjs';

function createGuidanceRepo(prefix) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  writeFileSync(resolve(repo, 'src/a.mjs'), 'export const a = 1;\n');
  initGitRepo(repo);
  return repo;
}

function briefFooter(repo, intent = 'Ajustar src/a.mjs') {
  const brief = buildDemandBrief({ repositoryRoot: repo, intent, workspaceObservation: observeWorkspace(repo) });
  const markdown = renderBriefMarkdown(brief);
  const index = markdown.indexOf('**Próximo passo:**');
  assert.ok(index >= 0, 'rodapé ausente');
  return { brief, markdown, footer: markdown.slice(index) };
}

export function runFlowGuidanceAc1() {
  const repo = createGuidanceRepo('aegis-guidance-ac1-');
  try {
    const { footer } = briefFooter(repo);
    for (const needle of [
      './aegis observe',
      './aegis act',
      'única ação legal',
      'revisão proporcional',
      'record-review PASS',
      './aegis verify-contract --dry-run',
      'selo humano',
      'JSON é o padrão',
      '`contract.md` é render somente leitura',
      'legado migra pela ação projetada',
    ]) {
      assert.ok(footer.includes(needle), `rodapé sem "${needle}": ${footer}`);
    }
    const audit = footer.indexOf('revisão proporcional');
    const record = footer.indexOf('record-review PASS');
    const dry = footer.indexOf('--dry-run');
    const seal = footer.indexOf('selo humano');
    assert.ok(audit >= 0 && audit < record && record < dry && dry < seal, footer);
    for (const forbidden of ['next --json', './aegis apply', '--dry-run &&']) {
      assert.equal(footer.includes(forbidden), false, `rodapé não deve impor "${forbidden}": ${footer}`);
    }
    return { footer };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

export async function runFlowGuidanceAc2() {
  const repo = createGuidanceRepo('aegis-guidance-ac2-');
  try {
    await writeInitArtifacts(repo, {
      projectRoot: null,
      sourceRoots: ['src'],
      architectureMarkdown: '# Arch\n',
      selectedIde: 'none',
      projectConfig: { sourceRoots: ['src'], protectedPaths: [] },
      ide: { adapter: null },
    }, { yes: true, force: true });
    const agents = readFileSync(resolve(repo, 'AGENTS.md'), 'utf8');
    for (const needle of [
      'observe',
      'act',
      'única ação legal',
      'JSON é o padrão',
      'legado migra pela ação projetada',
      'selo humano',
      'check --allow',
      'npx @farifran/aegis close',
    ]) {
      assert.ok(agents.includes(needle), `AGENTS sem "${needle}": ${agents}`);
    }
    for (const forbidden of ['next --json', 'decision.json', 'aegis apply', '--dry-run &&']) {
      assert.equal(agents.includes(forbidden), false, `AGENTS não deve impor "${forbidden}": ${agents}`);
    }
    return { agents };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

export function runFlowGuidanceAc3() {
  const repo = createGuidanceRepo('aegis-guidance-ac3-');
  try {
    const next = buildNextResponse({
      snapshot: {
        state: 'BRIEF_READY',
        nextAction: { kind: 'write_contract', command: './aegis verify-contract --dry-run', reason: 'redigir contrato' },
        allowedWrites: ['.harness/runtime/contract.json', '.harness/runtime/decision.json'],
      },
      errors: [],
    });
    assert.deepEqual(next.expected, { schema: 'aegis.contract_semantics.v1', format: 'compact', path: '.harness/runtime/decision.json' });
    const { markdown, footer } = briefFooter(repo);
    assert.equal(footer.includes('next --json'), false);
    assert.equal(footer.split('\n')[0].includes(next.expected.path), false);
    assert.ok(footer.includes('./aegis observe'));
    assert.ok(markdown.includes('## Esqueleto mínimo do contrato (`.harness/runtime/decision.json`, padrão JSON)'));
    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), '# contrato\n');
    const active = briefFooter(repo);
    assert.equal(active.markdown.includes('## Esqueleto mínimo do contrato'), false);
    assert.equal(active.footer.split('\n')[0].includes(next.expected.path), false);
    return { next, hasSkeletonWithoutContract: true, hasSkeletonWithContract: false };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
