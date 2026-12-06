import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import process from 'node:process';
import { buildDemandBrief, renderBriefMarkdown } from '../../scripts/lib/brief_renderer.mjs';
import { buildTopographicalMap } from '../../scripts/lib/topography.mjs';
import { observeWorkspace } from '../../scripts/lib/workspace_observer.mjs';

const rootDir = resolve(import.meta.dirname, '../..');
const askesisDir = resolve(rootDir, 'src/askesis');

if (!existsSync(askesisDir)) {
  process.stderr.write('[AEGIS][BENCH] src/askesis não encontrado; benchmark requer repositório-alvo presente.\n');
  process.exit(1);
}

const cases = [
  // A — PT-BR idiomático (linguagem de produto/usuário, sem termos técnicos)
  { id: 'A1', cat: 'A-PT-Produto', intent: 'Corrigir erro ao importar e exportar backup dos hábitos', expected: ['src/askesis/services/habitActions/io.ts'] },
  { id: 'A2', cat: 'A-PT-Produto', intent: 'Quando o usuário arrasta um card para outro horário o drop falha', expected: ['src/askesis/listeners/drag.ts', 'src/askesis/services/habitActions/scheduleManagement.ts'] },
  { id: 'A3', cat: 'A-PT-Produto', intent: 'Ao concluir todos os hábitos do dia o emblema de notificação do app não atualiza', expected: ['src/askesis/services/badge.ts', 'src/askesis/services/habitActions/statusTracking.ts'] },
  { id: 'A4', cat: 'A-PT-Produto', intent: 'A roleta giratória de datas perde o foco acessível no teclado', expected: ['src/askesis/render/rotary.ts', 'src/askesis/render/dom.ts'] },

  // B — PT-BR técnico (termos de domínio sem nome de arquivo)
  { id: 'B1', cat: 'B-PT-Técnico', intent: 'Corrigir validação de origem CORS e cabeçalhos HTTP na rota de sincronização', expected: ['src/askesis/api/_httpSecurity.ts', 'src/askesis/api/sync.ts'] },
  { id: 'B2', cat: 'B-PT-Técnico', intent: 'Ajustar criptografia AES-GCM de encrypt e decrypt antes de enviar ao worker', expected: ['src/askesis/services/crypto.ts', 'src/askesis/services/sync.worker.ts'] },
  { id: 'B3', cat: 'B-PT-Técnico', intent: 'Melhorar deduplicação fuzzy por distância de Levenshtein no merge de estados', expected: ['src/askesis/services/dataMerge/textMatching.ts', 'src/askesis/services/dataMerge/dedupStrategy.ts', 'src/askesis/services/dataMerge/merge.ts'] },
  { id: 'B4', cat: 'B-PT-Técnico', intent: 'Migração de estado antigo falha ao carregar dados persistidos no IndexedDB', expected: ['src/askesis/services/migration.ts', 'src/askesis/services/persistence.ts'] },

  // C — Sintomas de UI / Bug reports curtos (difíceis para léxico)
  { id: 'C1', cat: 'C-Bug-UI', intent: 'O botão de excluir permanentemente um hábito não limpa o estado depois de confirmar', expected: ['src/askesis/services/habitActions/deletion.ts', 'src/askesis/listeners/modals.ts'] },
  { id: 'C2', cat: 'C-Bug-UI', intent: 'Ao trocar o idioma do app a formatação de datas e números não atualiza', expected: ['src/askesis/i18n.ts', 'src/askesis/render.ts'] },
  { id: 'C3', cat: 'C-Bug-UI', intent: 'O gráfico de progresso semanal renderiza o SVG cortado em telas pequenas', expected: ['src/askesis/render/chart.ts', 'src/askesis/listeners/chart.ts'] },
  { id: 'C4', cat: 'C-Bug-UI', intent: 'No calendário mensal completo a navegação por setas do teclado pula o mês errado', expected: ['src/askesis/listeners/modals/fullCalendarHandlers.ts', 'src/askesis/render/calendarGrid.ts'] },

  // D — Inglês / símbolos de código conhecidos (sem nome de arquivo)
  { id: 'D1', cat: 'D-EN-Símbolo', intent: 'Fix toggleHabitStatus and handleSaveNote race condition on daily override', expected: ['src/askesis/services/habitActions/statusTracking.ts'] },
  { id: 'D2', cat: 'D-EN-Símbolo', intent: 'Guard safeBigIntFromUnknown and isUnsafeObjectKey against prototype pollution', expected: ['src/askesis/services/dataMerge/validation.ts'] },
  { id: 'D3', cat: 'D-EN-Símbolo', intent: 'Update selectBestQuote weighting for stoic quotes', expected: ['src/askesis/services/quoteEngine.ts', 'src/askesis/data/quotes.ts'] },
  { id: 'D4', cat: 'D-EN-Símbolo', intent: 'Prevent cache staleness in Service Worker offline HTML fallback', expected: ['src/askesis/sw.js'] },

  // E — Armadilhas vagas / transversais (testam se o discovery fica quieto em vez de alucinar arquivos)
  { id: 'E1', cat: 'E-Vago/Transv', intent: 'Auditoria geral de performance e consumo de memória do aplicativo', expectSilence: true },
  { id: 'E2', cat: 'E-Vago/Transv', intent: 'Revisar todos os catch vazios do projeto', expectScan: 'empty_catch' },
  { id: 'E3', cat: 'E-Vago/Transv', intent: 'Melhorar a experiência geral de onboarding para novos usuários', expectSilence: true },
  { id: 'E4', cat: 'E-Vago/Transv', intent: 'Investigar lentidão geral ao abrir o app em dispositivos móveis antigos', expectSilence: true },
];

const tObs0 = performance.now();
const obs = observeWorkspace(rootDir);
const obsMs = performance.now() - tObs0;
const fullTopo = buildTopographicalMap(obs.workspaceSkeleton, 2, 150);
const topoBytes = Object.entries(fullTopo).map(([p, names]) => `- \`${p}\`: ${names.join(', ')}`).join('\n').length;
const shortPath = (p) => p.replace(/^src\/askesis\//u, '');

const targeted = [];
const vague = [];

for (const c of cases) {
  const t0 = performance.now();
  const brief = buildDemandBrief({ repositoryRoot: rootDir, intent: c.intent, workspaceObservation: obs });
  const md = renderBriefMarkdown(brief);
  const ms = performance.now() - t0;

  const picks = brief.coverage.excerptedPaths;
  const next = brief.coverage.nextCandidates ?? [];
  const allSuggested = [...picks, ...next];
  const codeBytes = brief.sourceEvidence.reduce((s, e) => s + e.content.length, 0);

  if (c.expectSilence || c.expectScan) {
    const triggeredSilence = picks.length === 0 && Boolean(brief.topography);
    const triggeredScan = c.expectScan ? (brief.structuralScans ?? []).some((s) => s.id === c.expectScan) : false;
    vague.push({
      ...c,
      ms,
      mdBytes: md.length,
      codeBytes,
      picks: picks.map(shortPath),
      ok: c.expectScan ? triggeredScan : triggeredSilence,
      triggeredSilence,
      triggeredScan,
    });
    continue;
  }

  const hitsTop = c.expected.filter((e) => picks.includes(e));
  const hitsAll = c.expected.filter((e) => allSuggested.includes(e));
  const hitsTopo = c.expected.filter((e) => Object.hasOwn(fullTopo, e));
  const wastedBytes = brief.sourceEvidence
    .filter((e) => !c.expected.includes(e.path))
    .reduce((s, e) => s + e.content.length, 0);

  targeted.push({
    ...c,
    ms,
    mdBytes: md.length,
    codeBytes,
    wastedBytes,
    picks: picks.map(shortPath),
    next: next.slice(0, 3).map(shortPath),
    expectedShort: c.expected.map(shortPath),
    hitAnyTop: hitsTop.length > 0,
    hitAllTop: hitsTop.length === c.expected.length,
    hitAnyCand: hitsAll.length > 0,
    hitAllTopo: hitsTopo.length === c.expected.length,
    precisionTop: picks.length > 0 ? hitsTop.length / picks.length : 0,
    recallTop: hitsTop.length / c.expected.length,
  });
}

const isJson = process.argv.includes('--json');
const pct = (n) => `${(n * 100).toFixed(0)}%`;
const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

if (!isJson) {
  process.stdout.write(`=== AEGIS DISCOVERY BENCHMARK (Askesis: ${obs.discovery.files.length} arquivos, observeWorkspace=${obsMs.toFixed(0)}ms, topografia pura=${topoBytes} bytes) ===\n\n`);

  process.stdout.write('--- Casos com alvo definido (A–D: 16 demandas sem nome de arquivo) ---\n');
  for (const r of targeted) {
    const tag = r.hitAllTop ? 'EXACT' : (r.hitAnyTop ? 'PARTIAL' : (r.hitAnyCand ? 'CAND-ONLY' : 'MISS'));
    process.stdout.write(
      `[${r.id}][${tag.padEnd(9)}] (${r.ms.toFixed(0).padStart(3)}ms, ${String(r.mdBytes).padStart(5)}B, lixo=${String(r.wastedBytes).padStart(5)}B) `
      + `picks=[${r.picks.join(', ')}] | expected=[${r.expectedShort.join(', ')}]${r.hitAnyTop ? '' : ` | next=[${r.next.join(', ')}]`}\n`,
    );
  }

  process.stdout.write('\n--- Armadilhas vagas / transversais (E1–E4) ---\n');
  for (const r of vague) {
    const tag = r.ok ? 'PASS' : 'NOISE';
    process.stdout.write(
      `[${r.id}][${tag.padEnd(5)}] (${r.ms.toFixed(0).padStart(3)}ms, ${String(r.mdBytes).padStart(5)}B, code=${String(r.codeBytes).padStart(5)}B) `
      + `picks=[${r.picks.join(', ')}] silence=${r.triggeredSilence} scan=${r.triggeredScan}\n`,
    );
  }
}

const hitAnyTopRate = avg(targeted.map((r) => (r.hitAnyTop ? 1 : 0)));
const hitAllTopRate = avg(targeted.map((r) => (r.hitAllTop ? 1 : 0)));
const hitAnyCandRate = avg(targeted.map((r) => (r.hitAnyCand ? 1 : 0)));
const meanPrec = avg(targeted.map((r) => r.precisionTop));
const meanRec = avg(targeted.map((r) => r.recallTop));
const topoCoverRate = avg(targeted.map((r) => (r.hitAllTopo ? 1 : 0)));
const silenceOkRate = avg(vague.filter((r) => r.expectSilence).map((r) => (r.ok ? 1 : 0)));
const totalCodeBytes = targeted.reduce((s, r) => s + r.codeBytes, 0);
const totalWastedBytes = targeted.reduce((s, r) => s + r.wastedBytes, 0);
const silenceCases = vague.filter((r) => r.expectSilence);
const scanCases = vague.filter((r) => r.expectScan);
const avgMs = avg([...targeted, ...vague].map((r) => r.ms));

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify({
    targetedCount: targeted.length,
    hitAnyTop: targeted.filter((r) => r.hitAnyTop).length,
    hitAllTop: targeted.filter((r) => r.hitAllTop).length,
    hitAnyCand: targeted.filter((r) => r.hitAnyCand).length,
    meanPrec: +meanPrec.toFixed(4),
    meanRec: +meanRec.toFixed(4),
    totalCodeBytes,
    totalWastedBytes,
    wastedRate: +(totalWastedBytes / Math.max(totalCodeBytes, 1)).toFixed(4),
    avgMdBytes: Math.round(avg(targeted.map((r) => r.mdBytes))),
    avgPicks: +(avg(targeted.map((r) => r.picks.length))).toFixed(2),
    silenceOk: silenceCases.filter((r) => r.ok).length,
    silenceTotal: silenceCases.length,
    silenceNoiseBytes: silenceCases.reduce((s, r) => s + r.codeBytes, 0),
    scanOk: scanCases.filter((r) => r.ok).length,
    scanTotal: scanCases.length,
    topoBytes,
    topoCover: targeted.filter((r) => r.hitAllTopo).length,
    avgMs: +avgMs.toFixed(1),
  })}\n`);
  process.exit(0);
}

process.stdout.write('\n--- Resumo por categoria ---\n');
for (const cat of ['A-PT-Produto', 'B-PT-Técnico', 'C-Bug-UI', 'D-EN-Símbolo']) {
  const sub = targeted.filter((r) => r.cat === cat);
  process.stdout.write(
    `${cat.padEnd(14)}: Hit@Top2=${pct(avg(sub.map((r) => (r.hitAnyTop ? 1 : 0))))} `
    + `ExactAll=${pct(avg(sub.map((r) => (r.hitAllTop ? 1 : 0))))} `
    + `Hit@Cand=${pct(avg(sub.map((r) => (r.hitAnyCand ? 1 : 0))))} `
    + `Prec=${pct(avg(sub.map((r) => r.precisionTop)))} `
    + `Rec=${pct(avg(sub.map((r) => r.recallTop)))}\n`,
  );
}

process.stdout.write('\n--- Placar Global (Advogado do Diabo) ---\n');
process.stdout.write(`Hit@Top2 (ao menos 1 alvo entregue no código): ${pct(hitAnyTopRate)} (${targeted.filter((r) => r.hitAnyTop).length}/${targeted.length})\n`);
process.stdout.write(`ExactAll (todos os alvos entregues no código): ${pct(hitAllTopRate)} (${targeted.filter((r) => r.hitAllTop).length}/${targeted.length})\n`);
process.stdout.write(`Hit@Candidates (Top2 + "olhe também")        : ${pct(hitAnyCandRate)} (${targeted.filter((r) => r.hitAnyCand).length}/${targeted.length})\n`);
process.stdout.write(`Precisão média no Top2 / Recall médio no Top2: ${pct(meanPrec)} / ${pct(meanRec)}\n`);
process.stdout.write(`Bytes de código irrelevante injetado (A–D)   : ${totalWastedBytes} / ${totalCodeBytes} (${pct(totalWastedBytes / Math.max(totalCodeBytes, 1))})\n`);
process.stdout.write(`Silêncio léxico correto em vagas (E1,E3,E4)  : ${pct(silenceOkRate)} (${vague.filter((r) => r.expectSilence && r.ok).length}/3) — ruído médio quando falha: ${avg(vague.filter((r) => r.expectSilence && !r.ok).map((r) => r.codeBytes)).toFixed(0)}B\n`);
process.stdout.write(`Cobertura da Topografia pura (${topoBytes}B)     : ${pct(topoCoverRate)} (${targeted.filter((r) => r.hitAllTopo).length}/${targeted.length} casos com 100% dos alvos listados)\n`);
process.stdout.write(`Latência média de buildDemandBrief           : ${avg([...targeted, ...vague].map((r) => r.ms)).toFixed(0)}ms\n`);
