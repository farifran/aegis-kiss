import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import process from 'node:process';
import { buildDemandBrief, renderBriefMarkdown } from '../../scripts/lib/brief_renderer.mjs';
import { observeWorkspace } from '../../scripts/lib/workspace_observer.mjs';

const rootDir = resolve(import.meta.dirname, '../..');
if (!existsSync(resolve(rootDir, 'src/askesis'))) {
  process.stderr.write('[AEGIS][BENCH] src/askesis não encontrado; benchmark requer repositório-alvo presente.\n');
  process.exit(1);
}

// 5 demandas de alta complexidade multi-camada (3-4 elos: UI/evento -> serviço -> worker/persistência/validação)
const cases = [
  {
    id: 'X1',
    intent: 'Quando um conflito de histórico ocorre durante a sincronização em nuvem, o estado descriptografado do worker sobrescreve o progresso local antes da resolução no modal de deduplicação',
    expected: ['src/askesis/services/cloud.ts', 'src/askesis/services/sync.worker.ts', 'src/askesis/services/workerClient.ts', 'src/askesis/services/dataMerge/merge.ts', 'src/askesis/services/dataMerge/dedupModal.ts'],
  },
  {
    id: 'X2',
    intent: 'Ao concluir ou editar um hábito via ação em lote, os caches internos de seletores e cards DOM não invalidam na ordem correta e mostram contagem antiga na interface',
    expected: ['src/askesis/services/habitActions/statusTracking.ts', 'src/askesis/services/habitActions/shared.ts', 'src/askesis/services/selectors.ts', 'src/askesis/render/habits.ts', 'src/askesis/events.ts'],
  },
  {
    id: 'X3',
    intent: 'Mensagens dinâmicas de erro de sincronização e avisos de confirmação precisam escapar HTML em sinks sensíveis e manter paridade de chaves em todos os idiomas sem quebrar o fallback offline',
    expected: ['src/askesis/render/modals.ts', 'src/askesis/listeners/sync.ts', 'src/askesis/i18n.ts', 'src/askesis/sw.js'],
  },
  {
    id: 'X4',
    intent: 'Importar um backup legado com chaves malformadas passa pela migração sem rejeitar prototype pollution antes de gravar no IndexedDB',
    expected: ['src/askesis/services/habitActions/io.ts', 'src/askesis/services/migration.ts', 'src/askesis/services/dataMerge/validation.ts', 'src/askesis/services/persistence.ts'],
  },
  {
    id: 'X6',
    intent: 'Após confirmar ações destrutivas ou fechar painéis sobrepostos, o foco do teclado não retorna ao controle disparador nem anuncia atualização para leitores de tela',
    expected: ['src/askesis/render/modals.ts', 'src/askesis/listeners/modals.ts', 'src/askesis/services/habitActions/deletion.ts', 'src/askesis/render/dom.ts'],
  },
];

const obs = observeWorkspace(rootDir);
const shortPath = (p) => p.replace(/^src\/askesis\//u, '');
const rows = [];

for (const c of cases) {
  const t0 = performance.now();
  const brief = buildDemandBrief({ repositoryRoot: rootDir, intent: c.intent, workspaceObservation: obs });
  const md = renderBriefMarkdown(brief);
  const ms = performance.now() - t0;

  const picks = brief.coverage.excerptedPaths;
  const next = brief.coverage.nextCandidates ?? [];
  const callerFiles = [...new Set(brief.directCallers.flatMap((d) => d.locations.map((l) => l.replace(/:L\d+$/u, ''))))];
  const reachable = new Set([...picks, ...next, ...callerFiles]);
  const hitPicks = c.expected.filter((e) => picks.includes(e)).length;
  const hitReachable = c.expected.filter((e) => reachable.has(e)).length;

  rows.push({
    id: c.id,
    ms: +ms.toFixed(1),
    mdBytes: md.length,
    picks: picks.map(shortPath),
    next: next.map(shortPath),
    callerCount: brief.directCallers.length,
    hasTopo: Boolean(brief.topography),
    hitPicks,
    hitReachable,
    expectedCount: c.expected.length,
  });
}

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify({ files: obs.discovery.files.length, rows }, null, 2)}\n`);
} else {
  process.stdout.write(`=== AEGIS COMPLEX MULTI-LAYER BENCHMARK (${obs.discovery.files.length} arquivos em src/askesis) ===\n\n`);
  for (const r of rows) {
    process.stdout.write(
      `[${r.id}] (${String(r.ms).padStart(5)}ms, ${String(r.mdBytes).padStart(5)}B, callers=${r.callerCount}, topo=${r.hasTopo}) `
      + `top2=${r.hitPicks}/${r.expectedCount} reachable=${r.hitReachable}/${r.expectedCount} picks=[${r.picks.join(', ')}] next=[${r.next.slice(0, 4).join(', ')}]\n`,
    );
  }
}
