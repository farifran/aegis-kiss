import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildContractDraft, draftTemplate, runHunterForDemand, runSyntaxProbeGate } from './compact_driver.mjs';
import { resolveRuntimePaths } from './workspace_observer.mjs';

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-driver-'));
  mkdirSync(join(root, '.harness/runtime'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  return { root, paths: resolveRuntimePaths(root) };
}

test('rascunho preenchido vira template do contrato, risk só high', () => {
  const t = draftTemplate('ordenar lista em src/sort.mjs', ['src/sort.mjs', 'src/outro.mjs']);
  assert.deepEqual(t.authorizedFiles, ['src/sort.mjs', 'src/sort.test.mjs:novo']); // código+teste; candidato do brief não pré-autoriza
  const sep = draftTemplate('corrigir src/merge.ts', ['tests/merge.test.ts']);
  assert.deepEqual(sep.authorizedFiles, ['src/merge.ts', 'tests/merge.test.ts']);
  assert.deepEqual(t.scope, ['ordenar lista em src/sort.mjs']);
  assert.equal(t.scenarios.length, 2);
  assert.equal('risk' in t, false);
  const high = buildContractDraft('migrar payment ledger em src/pay.mjs');
  assert.equal(high.fields.risk, 'high');
});

test('caçador desligado não roda nem toca questions.json', async () => {
  const { root, paths } = tempRepo();
  writeFileSync(join(root, '.harness/runtime/questions.json'), '{"questions":[],"answers":null}');
  const r = await runHunterForDemand({ paths, demand: 'ordenar lista', config: /** @type {any} */ (null) });
  assert.equal(r.status, 'off');
  assert.equal(existsSync(join(root, '.harness/runtime/hunter-ledger.json')), false);
  assert.equal(existsSync(join(root, '.harness/runtime/questions.json')), true);
});

test('caçador ligado pergunta, persiste questions+ledger, proveniência pronta', async () => {
  const { root, paths } = tempRepo();
  const r = await runHunterForDemand({
    paths, demand: 'retornar array ordenado de src/sort.mjs', knownPaths: ['src/sort.mjs'],
    config: { enabled: true, command: ['node', '-e', ''], model: 'hunter-x', robotModel: 'robot-y', maxQuestions: 2, timeoutMs: 5000 },
    callHunter: async () => JSON.stringify({ questions: [{ field: 'ordem', question: 'qual ordem?', options: ['alfabética', 'hierarquia'], why_material: 'muda a saída' }] }),
  });
  assert.equal(r.status, 'asked');
  const state = JSON.parse(readFileSync(join(root, '.harness/runtime/questions.json'), 'utf8'));
  assert.equal(state.source, 'ambiguity_hunter');
  assert.equal(state.questions[0].assumption, 'qual ordem?');
  assert.deepEqual(state.questions[0].options, ['alfabética', 'hierarquia']);
  assert.equal(state.answers, null);
  const ledger = JSON.parse(readFileSync(join(root, '.harness/runtime/hunter-ledger.json'), 'utf8'));
  assert.match(ledger.summary, /hunter=asked/);
});

test('caçador silencioso limpa pergunta velha; falha abre sem bloquear', async () => {
  const { root, paths } = tempRepo();
  writeFileSync(join(root, '.harness/runtime/questions.json'), '{"source":"ambiguity_hunter","questions":[{"assumption":"velha"}],"answers":null}');
  const cfg = { enabled: true, command: ['node'], model: 'h', robotModel: 'r', maxQuestions: 2, timeoutMs: 5000 };
  const silent = await runHunterForDemand({ paths, demand: 'somar preços', config: cfg, callHunter: async () => '{"questions":[]}' });
  assert.equal(silent.status, 'silent');
  assert.equal(existsSync(join(root, '.harness/runtime/questions.json')), false);
  const failed = await runHunterForDemand({ paths, demand: 'somar preços', config: cfg, callHunter: async () => { throw new Error('provider down'); } });
  assert.equal(failed.status, 'failed_open');
  const ledger = JSON.parse(readFileSync(join(root, '.harness/runtime/hunter-ledger.json'), 'utf8'));
  assert.match(ledger.summary, /hunter=failed_open/);
});

test('caçador mesmo modelo do robô falha aberto, nunca pergunta', async () => {
  const { paths } = tempRepo();
  const r = await runHunterForDemand({
    paths, demand: 'ordenar',
    config: { enabled: true, command: ['node', '-e', 'process.stdout.write("{}")'], model: 'same', robotModel: 'same', maxQuestions: 2, timeoutMs: 5000 },
  });
  assert.equal(r.status, 'failed_open');
  assert.match(r.ledger?.error ?? '', /hunter_model_equals_robot_model/);
});

test('gate barra sintaxe/truncamento no close e libera código bom', async () => {
  const { root, paths } = tempRepo();
  writeFileSync(join(root, 'src/add.mjs'), 'export function add(a, b) {\n  return a + ;\n}\n');
  let r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config: /** @type {any} */ (null) });
  assert.equal(r.ok, false); assert.equal(r.code, 'SYNTAX_ERROR'); assert.equal(r.path, 'src/add.mjs');
  writeFileSync(join(root, 'src/add.mjs'), 'export function add(a, b) { return a + b;');
  r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config: /** @type {any} */ (null) });
  assert.equal(r.code, 'CODE_TRUNCATED');
  writeFileSync(join(root, 'src/add.mjs'), 'export function add(a, b) { return a + b; }\n');
  r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs', 'src/novo.mjs:novo', 'README.md'], config: /** @type {any} */ (null) });
  assert.equal(r.ok, true); assert.equal(r.files.length, 1);
  assert.match(r.files[0].ledger.summary, /gate=syntax-probe/);
});

test('probe configurado executa e barra resultado errado', async () => {
  const { root, paths } = tempRepo();
  writeFileSync(join(root, 'src/add.mjs'), 'export function add(a, b) { return a - b; }\n');
  const config = { enabled: true, cases: [{ file: 'src/add.mjs', name: 'add-pos', call: 'add', args: [2, 3], expect: 5 }] };
  let r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config, executeProbe: true });
  assert.equal(r.ok, false); assert.equal(r.code, 'PROBE_FAILED');
  writeFileSync(join(root, 'src/add.mjs'), 'export function add(a, b) { return a + b; }\n');
  r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config, executeProbe: true });
  assert.equal(r.ok, true); assert.match(r.files[0].ledger.summary, /probe=1\/1/);
  const off = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config: { enabled: false, cases: [] } });
  assert.equal(off.code, 'GATE_OFF');
});

test('syntaxProbe inválido falha fechado; caso fora do contrato não some', async () => {
  const { root, paths } = tempRepo();
  writeFileSync(join(root, 'src/add.mjs'), 'export function add(a, b) { return a + b; }\n');
  mkdirSync(join(root, '.harness/config'), { recursive: true });
  writeFileSync(join(root, '.harness/config/project.json'), JSON.stringify({
    sourceRoots: ['src'],
    syntaxProbe: { cases: [{ file: 'src/add.mjs', call: 123, args: [1, 1], expect: 2 }] },
  }));
  let r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], executeProbe: true });
  assert.equal(r.ok, false); assert.equal(r.code, 'PROBE_CONFIG_INVALID');
  assert.match(r.errors[0], /syntaxProbe inválido/);
  writeFileSync(join(root, '.harness/config/project.json'), JSON.stringify({
    sourceRoots: ['src'],
    syntaxProbe: { cases: [{ file: 'src/other.mjs', name: 'x', call: 'add', args: [1, 1], expect: 2 }] },
  }));
  r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], executeProbe: true });
  assert.equal(r.ok, false); assert.equal(r.code, 'PROBE_CASE_UNMATCHED');
  assert.deepEqual(r.unmatchedCases, ['src/other.mjs']);
});

test('probe não cai em default quando o export declarado não existe', async () => {
  const { root, paths } = tempRepo();
  writeFileSync(join(root, 'src/add.mjs'), 'export default function add(a, b) { return a + b; }\nexport function other() { return 0; }\n');
  const missing = { enabled: true, cases: [{ file: 'src/add.mjs', name: 'add-pos', call: 'add', args: [2, 3], expect: 5 }] };
  let r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config: missing, executeProbe: true });
  assert.equal(r.ok, false); assert.equal(r.code, 'PROBE_FAILED');
  assert.match(String(r.repair.failures[0].error), /export add is not a function/);
  const asDefault = { enabled: true, cases: [{ file: 'src/add.mjs', name: 'add-pos', call: 'default', args: [2, 3], expect: 5 }] };
  r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config: asDefault, executeProbe: true });
  assert.equal(r.ok, true);
});

test('diabo: regex literal válido não é truncamento; probe sem selo não executa', async () => {
  const { root, paths } = tempRepo();
  writeFileSync(join(root, 'src/add.mjs'), 'export const re = /}/;\nexport function add(a, b) { return a + b; }\n');
  let r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config: /** @type {any} */ (null) });
  assert.equal(r.ok, true);
  const config = { enabled: true, cases: [{ file: 'src/add.mjs', name: 'x', call: 'add', args: [1, 1], expect: 99 }] };
  r = await runSyntaxProbeGate({ paths, authorizedPaths: ['src/add.mjs'], config, executeProbe: false });
  assert.equal(r.ok, true);
  assert.deepEqual(r.skipped, [{ path: 'src/add.mjs', reason: 'probe-requires-seal' }]);
});
