import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { buildNextResponse } from '../../../lib/flow_control.mjs';
import { writeInitArtifacts } from '../../../lib/project_onboarding.mjs';
import { observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { initGitRepo } from '../_helpers.mjs';

// Fase 3 caixa-preta (dieta de orientação): instrumento reproduzível de bytes
// de guidance por sessão = bloco AGENTS gerado + rodapé de fluxo do brief +
// decisionSchema.rules em prosa, medidos neste fixture canônico.
// Baseline pré-Fase-3 (topo 7e07338, medido 2026-12-21): AGENTS 614 B +
// rodapé 628 B + rules 629 B = 1.871 B. Gate: queda >= 70% (<= 561 B).
export const GUIDANCE_BASELINE_BYTES = 1871;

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

function briefMarkdown(repo, intent = 'Ajustar src/a.mjs') {
  const brief = buildDemandBrief({ repositoryRoot: repo, intent, workspaceObservation: observeWorkspace(repo) });
  return { brief, markdown: renderBriefMarkdown(brief) };
}

async function generatedAgents(repo) {
  await writeInitArtifacts(repo, {
    projectRoot: null,
    sourceRoots: ['src'],
    architectureMarkdown: '# Arch\n',
    selectedIde: 'none',
    projectConfig: { sourceRoots: ['src'], protectedPaths: [] },
    ide: { adapter: null },
  }, { yes: true, force: true });
  return readFileSync(resolve(repo, 'AGENTS.md'), 'utf8');
}

export function measureGuidanceBytes({ agents, markdown, next }) {
  const footerLine = markdown.split('\n').find((line) => line.startsWith('**Próximo passo:**'));
  const parts = {
    agents: Buffer.byteLength(agents, 'utf8'),
    footer: footerLine ? Buffer.byteLength(`${footerLine}\n`, 'utf8') : 0,
    rules: next.decisionSchema?.rules ? Buffer.byteLength(JSON.stringify(next.decisionSchema.rules), 'utf8') : 0,
  };
  return { ...parts, total: parts.agents + parts.footer + parts.rules };
}

function nextResponse() {
  return buildNextResponse({
    snapshot: {
      state: 'BRIEF_READY',
      nextAction: { kind: 'write_contract', command: './aegis observe', reason: 'redigir contrato' },
      allowedWrites: ['.harness/runtime/decision.json'],
    },
    errors: [],
  });
}

export function runFlowGuidanceAc1() {
  const repo = createGuidanceRepo('aegis-guidance-ac1-');
  try {
    const { brief, markdown } = briefMarkdown(repo);
    // Brief é evidência pura: sem rodapé de fluxo, sem esqueleto de contrato.
    for (const forbidden of ['**Próximo passo:**', '## Esqueleto mínimo do contrato', 'ask_question', 'record-review', 'verify-contract --dry-run', 'handoff --context-bytes']) {
      assert.equal(markdown.includes(forbidden), false, `brief não deve conter guidance "${forbidden}"`);
    }
    assert.equal(brief.schema, 'aegis.brief.v1', 'brief JSON é o formato primário do modelo');
    return { markdown };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

export async function runFlowGuidanceAc2() {
  const repo = createGuidanceRepo('aegis-guidance-ac2-');
  try {
    const agents = await generatedAgents(repo);
    for (const needle of ['observe', 'act', 'não leia internos do Aegis', 'check --allow', '| npx @farifran/aegis act']) {
      assert.ok(agents.includes(needle), `AGENTS sem "${needle}": ${agents}`);
    }
    for (const forbidden of ['next --json', 'decision.json', 'aegis apply', 'contract.md', 'verify-contract', 'handoff', 'close']) {
      assert.equal(agents.includes(forbidden), false, `AGENTS bootstrap não deve ensinar "${forbidden}": ${agents}`);
    }
    const contentLines = agents.split('\n').filter((line) => line.trim() && !line.startsWith('<!--'));
    assert.ok(contentLines.length <= 3, `bootstrap deve ter 1-3 linhas de conteúdo: ${contentLines.length}`);
    return { agents };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

export async function runFlowGuidanceAc3() {
  const repo = createGuidanceRepo('aegis-guidance-ac3-');
  try {
    const next = nextResponse();
    assert.deepEqual(next.expected, { schema: 'aegis.contract_semantics.v1', format: 'compact', path: '.harness/runtime/decision.json' });
    assert.ok(next.decisionSchema?.template, 'template continua projetado');
    assert.equal('rules' in next.decisionSchema, false, 'decisionSchema.rules em prosa removidas');
    const agents = await generatedAgents(repo);
    const { markdown } = briefMarkdown(repo);
    const guidance = measureGuidanceBytes({ agents, markdown, next });
    assert.equal(guidance.footer, 0);
    assert.equal(guidance.rules, 0);
    assert.ok(
      guidance.total <= Math.floor(GUIDANCE_BASELINE_BYTES * 0.3),
      `guidance ${guidance.total} B deve cair >=70% vs baseline ${GUIDANCE_BASELINE_BYTES} B`,
    );
    return { next, guidance, baseline: GUIDANCE_BASELINE_BYTES };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
