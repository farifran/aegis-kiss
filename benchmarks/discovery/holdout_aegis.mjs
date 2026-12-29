import { cpSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import process from 'node:process';
import { buildDemandBrief, renderBriefMarkdown } from '../../lib/lib/brief_renderer.mjs';
import { buildTopographicalMap } from '../../lib/lib/topography.mjs';
import { observeWorkspace } from '../../lib/lib/workspace_observer.mjs';

const rootDir = resolve(import.meta.dirname, '../..');
const libDir = resolve(rootDir, 'lib');

const cases = [
  { id: 'H1', cat: 'Holdout-PT', intent: 'O bloqueio automático de edição fora dos arquivos autorizados deixa passar caminhos com letra maiúscula diferente no macOS', expected: ['lib/lib/hook_runtime.mjs', 'lib/lib/path_guard.mjs'] },
  { id: 'H2', cat: 'Holdout-PT', intent: 'O verificador do contrato está reclamando falsamente de pendência quando o texto usa a palavra todo em português', expected: ['lib/lib/contract_verifier.mjs'] },
  { id: 'H3', cat: 'Holdout-PT', intent: 'Adicionar suporte para detectar comandos de teste e setup do projeto automaticamente durante o onboarding', expected: ['lib/lib/project_onboarding.mjs'] },
  { id: 'H4', cat: 'Holdout-PT', intent: 'Ao importar uma demanda longa de um bug report do GitHub o limite de tamanho falha', expected: ['lib/lib/issue_intake.mjs'] },
  { id: 'H5', cat: 'Holdout-PT', intent: 'Comentário dentro de template string multilinhas quebra a detecção de supressão no diff', expected: ['lib/lib/workspace_skeleton.mjs', 'lib/lib/product_checker.mjs'] },
  { id: 'H6', cat: 'Holdout-PT', intent: 'Chamadores reais entre arquivos via alias de caminho do tsconfig não aparecem no contexto quando há homônimo local', expected: ['lib/lib/ts_resolver.mjs'] },
  { id: 'H7', cat: 'Holdout-PT', intent: 'O mapa compacto de símbolos está cortando funções importantes antes das constantes grandes do projeto', expected: ['lib/lib/topography.mjs'] },
  { id: 'H8', cat: 'Holdout-EN', intent: 'Test runner output parser merges nested subtest counts instead of counting only leaf test cases', expected: ['lib/lib/node_test_reporter.mjs', 'lib/lib/product_checker.mjs'] },
  { id: 'H9', cat: 'Holdout-Vago', intent: 'Auditoria geral de desempenho e consumo de memória na inicialização', expectSilence: true },
  { id: 'H10', cat: 'Holdout-Vago', intent: 'Melhorar a legibilidade geral e organização das mensagens de erro do projeto', expectSilence: true },
  { id: 'H11', cat: 'Holdout-Vago', intent: 'Investigar lentidão geral ao rodar em notebooks com pouca memória', expectSilence: true },
  { id: 'H12', cat: 'Holdout-Scan', intent: 'Revisar todos os catch vazios existentes no código', expectScan: 'empty_catch' },
];

const tmpRepo = mkdtempSync(resolve(tmpdir(), 'aegis-holdout-'));
const isJson = process.argv.includes('--json');

try {
  cpSync(libDir, resolve(tmpRepo, 'lib'), { recursive: true });
  const tObs0 = performance.now();
  const obs = observeWorkspace(tmpRepo);
  const obsMs = performance.now() - tObs0;
  const fullTopo = buildTopographicalMap(obs.workspaceSkeleton, 2, 150);
  const topoBytes = Object.entries(fullTopo).map(([p, names]) => `- \`${p}\`: ${names.join(', ')}`).join('\n').length;
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const pct = (n) => `${(n * 100).toFixed(0)}%`;

  const targeted = [];
  const vague = [];

  for (const c of cases) {
    const t0 = performance.now();
    const brief = buildDemandBrief({ repositoryRoot: tmpRepo, intent: c.intent, workspaceObservation: obs });
    const md = renderBriefMarkdown(brief);
    const ms = performance.now() - t0;

    const picks = brief.coverage.excerptedPaths;
    const next = brief.coverage.nextCandidates ?? [];
    const allSuggested = [...picks, ...next];
    // Brief pull-only: sourceEvidence não carrega content. Peso = tamanho
    // em disco dos arquivos sugeridos (custo se o modelo puxar os picks).
    const pickBytes = (paths) => paths.reduce((sum, rel) => {
      try { return sum + statSync(resolve(tmpRepo, rel)).size; } catch { return sum; }
    }, 0);
    const codeBytes = pickBytes(picks);

    if (c.expectSilence || c.expectScan) {
      const triggeredSilence = picks.length === 0 && Boolean(brief.topography);
      const triggeredScan = c.expectScan ? (brief.structuralScans ?? []).some((s) => s.id === c.expectScan) : false;
      vague.push({ ...c, ms, mdBytes: md.length, codeBytes, picks, discoveryStatus: brief.discovery.status, discoveryReasons: brief.discovery.reasons, ok: c.expectScan ? triggeredScan : triggeredSilence, triggeredSilence, triggeredScan });
      continue;
    }

    const hitsTop = c.expected.filter((e) => picks.includes(e));
    const hitsAll = c.expected.filter((e) => allSuggested.includes(e));
    const hitsTopo = c.expected.filter((e) => Object.hasOwn(fullTopo, e));
    const wastedBytes = pickBytes(picks.filter((rel) => !c.expected.includes(rel)));

    targeted.push({
      ...c,
      ms,
      mdBytes: md.length,
      codeBytes,
      wastedBytes,
      picks,
      next: next.slice(0, 3),
      expectedShort: c.expected,
      hitAnyTop: hitsTop.length > 0,
      hitAllTop: hitsTop.length === c.expected.length,
      hitAnyCand: hitsAll.length > 0,
      hitAllTopo: hitsTopo.length === c.expected.length,
      precisionTop: picks.length > 0 ? hitsTop.length / picks.length : 0,
      recallTop: hitsTop.length / c.expected.length,
      discoveryStatus: brief.discovery.status,
      discoveryReasons: brief.discovery.reasons,
    });
  }

  const meanPrec = avg(targeted.map((r) => r.precisionTop));
  const meanRec = avg(targeted.map((r) => r.recallTop));
  const totalCodeBytes = targeted.reduce((s, r) => s + r.codeBytes, 0);
  const totalWastedBytes = targeted.reduce((s, r) => s + r.wastedBytes, 0);
  const silenceCases = vague.filter((r) => r.expectSilence);
  const scanCases = vague.filter((r) => r.expectScan);
  const avgMs = avg([...targeted, ...vague].map((r) => r.ms));

  if (isJson) {
    process.stdout.write(`${JSON.stringify({
      files: obs.discovery.files.length,
      targetedCount: targeted.length,
      hitAnyTop: targeted.filter((r) => r.hitAnyTop).length,
      hitAllTop: targeted.filter((r) => r.hitAllTop).length,
      hitAnyCand: targeted.filter((r) => r.hitAnyCand).length,
      meanPrec: +meanPrec.toFixed(4),
      meanRec: +meanRec.toFixed(4),
      totalCodeBytes,
      totalWastedBytes,
      wastedRate: +(totalWastedBytes / Math.max(totalCodeBytes, 1)).toFixed(4),
      silenceOk: silenceCases.filter((r) => r.ok).length,
      silenceTotal: silenceCases.length,
      silenceUnknown: silenceCases.filter((r) => r.discoveryStatus === 'UNKNOWN').length,
      targetedCandidates: targeted.filter((r) => r.discoveryStatus === 'CANDIDATES').length,
      targetedIncomplete: targeted.filter((r) => r.discoveryStatus === 'INCOMPLETE').length,
      silenceNoiseBytes: silenceCases.reduce((s, r) => s + r.codeBytes, 0),
      scanOk: scanCases.filter((r) => r.ok).length,
      scanTotal: scanCases.length,
      topoBytes,
      topoCover: targeted.filter((r) => r.hitAllTopo).length,
      avgMs: +avgMs.toFixed(1),
    })}\n`);
  } else {
    process.stdout.write(`=== AEGIS HOLDOUT (Aegis KISS lib/: ${obs.discovery.files.length} arquivos, observe=${obsMs.toFixed(0)}ms, topo=${topoBytes}B) ===\n\n`);
    for (const r of targeted) {
      const tag = r.hitAllTop ? 'EXACT' : (r.hitAnyTop ? 'PARTIAL' : (r.hitAnyCand ? 'CAND-ONLY' : 'MISS'));
      process.stdout.write(`[${r.id}][${tag.padEnd(9)}] (${r.ms.toFixed(0).padStart(3)}ms, ${String(r.mdBytes).padStart(5)}B, lixo=${String(r.wastedBytes).padStart(5)}B) picks=[${r.picks.join(', ')}] | expected=[${r.expectedShort.join(', ')}]${r.hitAnyTop ? '' : ` | next=[${r.next.join(', ')}]`}\n`);
    }
    process.stdout.write('\n');
    for (const r of vague) {
      const tag = r.ok ? 'PASS' : 'NOISE';
      process.stdout.write(`[${r.id}][${tag.padEnd(5)}] (${r.ms.toFixed(0).padStart(3)}ms, code=${String(r.codeBytes).padStart(5)}B) picks=[${r.picks.join(', ')}] silence=${r.triggeredSilence} scan=${r.triggeredScan}\n`);
    }
    process.stdout.write(`\nResumo Holdout: Hit@Top=${targeted.filter((r) => r.hitAnyTop).length}/${targeted.length} Exact=${targeted.filter((r) => r.hitAllTop).length}/${targeted.length} Prec=${pct(meanPrec)} Rec=${pct(meanRec)} Waste=${pct(totalWastedBytes / Math.max(totalCodeBytes, 1))} Silence=${silenceCases.filter((r) => r.ok).length}/${silenceCases.length} Scan=${scanCases.filter((r) => r.ok).length}/${scanCases.length} Ms=${avgMs.toFixed(0)}ms\n`);
  }
} finally {
  rmSync(tmpRepo, { recursive: true, force: true });
}
