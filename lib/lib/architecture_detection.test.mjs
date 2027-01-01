import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { analyzeProjectForInit } from './project_onboarding.mjs';

function fixture(files) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-arch-detect-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { typescript: '^5' } }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  return repo;
}
const run = (files, options = {}) => {
  const repo = fixture(files);
  try { return analyzeProjectForInit(repo, { env: {}, ...options }); }
  finally { rmSync(repo, { recursive: true, force: true }); }
};

test('local-first explícito em README/AGENTS vira hard e dispensa repergunta', () => {
  const plan = run({
    'src/app.ts': 'export const db = indexedDB;\n',
    'README.md': 'Local-first por padrão; sync opt-in cifrado com AES-GCM, servidor guarda ciphertext. Funciona offline.\n',
    'AGENTS.md': '# regras\n',
  });
  assert.match(plan.architectureMarkdown, /`LOCAL-FIRST` \[hard\]/u);
  assert.equal(plan.architectureSignals.localFirst.level, 'high');
  assert.ok(!plan.questions.some((q) => q.id === 'data'));
});

test('sinal fraco só IndexedDB não vira hard: pergunta confirma', () => {
  const plan = run({ 'src/app.ts': 'export const db = indexedDB;\n' });
  assert.doesNotMatch(plan.architectureMarkdown, /LOCAL-FIRST/u);
  assert.equal(plan.architectureSignals.localFirst.level, 'low');
  const q = plan.questions.find((item) => item.id === 'data');
  assert.match(q?.explanation ?? '', /Sinal fraco detectado \(IndexedDB\)/u);
  assert.ok(plan.warnings.some((w) => /não virou regra \[hard\]/u.test(w)));
});

test('três sinais independentes sem frase explícita têm confiança alta', () => {
  const plan = run({
    'src/app.ts': 'export const db = indexedDB; export const c = "AES-GCM ciphertext";\n',
    'README.md': 'Sync opcional. Service worker para uso offline.\n',
  });
  assert.equal(plan.architectureSignals.localFirst.level, 'high');
  assert.match(plan.architectureMarkdown, /`LOCAL-FIRST` \[hard\]/u);
});

test('diabo: resposta humana cloud-ok vence detecção e não duplica local-first', () => {
  const files = {
    'src/app.ts': 'export const x = 1;\n',
    'README.md': 'Local-first, sync opt-in cifrado AES-GCM, offline.\n',
  };
  const cloud = run(files, { answers: { data: 'cloud-ok' } });
  assert.doesNotMatch(cloud.architectureMarkdown, /`LOCAL-FIRST`/u);
  assert.match(cloud.architectureMarkdown, /`DATA-EGRESS`/u);
  const local = run(files, { answers: { data: 'local-first' } });
  assert.equal(local.architectureMarkdown.match(/`LOCAL-FIRST`/gu)?.length, 1);
});

test('diabo: relógio e TS sozinhos não viram hard no chute; strict real vira', () => {
  const weak = run({ 'src/app.ts': 'export const now = Date.now();\n' });
  assert.match(weak.architectureMarkdown, /`DETERMINISTIC-TIME` \[default\]/u);
  assert.doesNotMatch(weak.architectureMarkdown, /DETERMINISTIC-TIME[^\n]*forbid/u);
  assert.match(weak.architectureMarkdown, /`STRICT-TYPES` \[default\]/u);
  const strict = run({
    'src/app.ts': 'export const x: number = 1;\n',
    'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
    'README.md': 'Tempo determinístico: timestamp por parâmetro explícito.\n',
  });
  assert.match(strict.architectureMarkdown, /`DETERMINISTIC-TIME` \[hard\] \[forbid:/u);
  assert.match(strict.architectureMarkdown, /`STRICT-TYPES` \[hard\]/u);
});

test('Askesis-like: docs/ARCHITECTURE lido, worker/camadas/a11y/locales detectados', () => {
  const plan = run({
    'src/app.ts': 'export const db = indexedDB;\n',
    'locales/pt.json': '{}\n',
    'README.md': 'Local-first. Acessibilidade com ARIA e teclado. Web Worker para criptografia.\n',
    'docs/ARCHITECTURE.md': 'Camadas: UI, domínio, infraestrutura de persistência/sync.\n',
  });
  for (const id of ['LOCAL-FIRST', 'WORKER-OFFLOAD', 'LAYERED-BOUNDARIES', 'ACCESSIBILITY-I18N']) {
    assert.match(plan.architectureMarkdown, new RegExp(id, 'u'));
  }
  assert.match(plan.architectureMarkdown, /paridade de locales/u);
  assert.ok(plan.warnings.some((w) => /docs\/ARCHITECTURE\.md existente foi lido/u.test(w)));
});

test('diabo: negação de local-first e localStorage sozinho não viram hard', () => {
  const neg = run({ 'src/app.ts': 'export const x = 1;\n', 'README.md': 'Este produto não é local-first; dados vivem na nuvem.\n' });
  assert.doesNotMatch(neg.architectureMarkdown, /LOCAL-FIRST/u);
  const weak = run({ 'src/app.ts': 'export const x = localStorage;\n' });
  assert.equal(weak.architectureSignals.localFirst.level, 'low');
  assert.doesNotMatch(weak.architectureMarkdown, /LOCAL-FIRST/u);
});
