import assert from 'node:assert/strict';
import test from 'node:test';

// Fase 0 do plano caixa-preta (escopo A): o modelo pode ler código do
// produto; não deve precisar ler código/docs/help do Aegis para operar.
// Este oráculo congela as tarefas de conformidade e o instrumento que
// classifica leituras. A Fase 1 adiciona o driver cego sobre observe/act.

export const BLACKBOX_ORACLE = Object.freeze([
  { id: 'normal', phase: 1, expect: 'submit_decision -> human_seal -> close -> done' },
  { id: 'injected-field-error', phase: 1, expect: 'erro INPUT com field e correção em 1 retry' },
  { id: 'high-risk-review', phase: 2, expect: 'attest_review sem placeholder' },
  { id: 'legacy-markdown', phase: 2, expect: 'migrate_contract projetado como única ação' },
  { id: 'seal-pending', phase: 1, expect: 'actor=human, modelo não age' },
  { id: 'check-failing', phase: 2, expect: 'erro CHECK com arquivo/linha e fix' },
  { id: 'stale-revision', phase: 1, expect: 'STATE_STALE com envelope novo' },
]);

// Linha de base medida no A/B fatorial pós-migração (120 execuções).
export const BLACKBOX_BASELINE = Object.freeze({
  compactCloseProtocolBytes: 7203,
  compactCloseCommands: 4,
  quality: 100,
  closure: '120/120',
  phase1ByteGate: Math.floor(7203 * 1.05),
});

const SYSTEM_PREFIXES = [
  'lib/', '.agents/', '.opencode/', 'docs/', 'tools/', 'bin/',
  'node_modules/@farifran/aegis/',
];
const SYSTEM_FILES = new Set([
  'simple.md', 'README.md', 'README.en.md', 'ARCHITECTURE.md', 'aegis',
]);

/** Classifica uma leitura do modelo: 'system' | 'runtime' | 'product'. */
export function classifyModelRead(rawPath) {
  const path = String(rawPath ?? '').replaceAll('\\', '/').replace(/^\.\//u, '');
  if (path.startsWith('.harness/runtime/')) return 'runtime';
  if (SYSTEM_FILES.has(path)) return 'system';
  if (SYSTEM_PREFIXES.some((prefix) => path.startsWith(prefix))) return 'system';
  return 'product';
}

/** Instrumento da Fase 0: conta leituras por classe a partir de um trace. */
export function countSystemReads(trace) {
  const counts = { system: 0, runtime: 0, product: 0 };
  for (const entry of trace) counts[classifyModelRead(entry)] += 1;
  return counts;
}

test('Caixa-preta Fase 0 AC-1: oráculo congelado e linha de base medida', () => {
  assert.deepEqual(BLACKBOX_ORACLE.map((task) => task.id), [
    'normal', 'injected-field-error', 'high-risk-review', 'legacy-markdown',
    'seal-pending', 'check-failing', 'stale-revision',
  ]);
  assert.equal(BLACKBOX_BASELINE.compactCloseProtocolBytes, 7203);
  assert.equal(BLACKBOX_BASELINE.phase1ByteGate, 7563);
});

test('Caixa-preta Fase 0 AC-2: classificador separa sistema, runtime e produto', () => {
  const counts = countSystemReads([
    'src/calc.ts', 'src/calc.test.ts',
    '.harness/runtime/brief.md', '.harness/runtime/decision.json',
    'lib/lib/flow_control.mjs', 'simple.md', 'README.md',
    'node_modules/@farifran/aegis/lib/lib/trust_state.mjs',
    '.opencode/plugin.mjs', 'docs/contrato-risco-alto.md',
  ]);
  assert.deepEqual(counts, { system: 6, runtime: 2, product: 2 });
  assert.equal(classifyModelRead('./src/index.ts'), 'product');
  assert.equal(countSystemReads(['src/a.ts', '.harness/runtime/contract.json']).system, 0);
});
