import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeProjectForInit } from '../../lib/project_onboarding.mjs';

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-init-questions-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-proj', version: '0.1.0' }));
  writeFileSync(join(dir, 'index.ts'), 'export const x = 1;\n');
  return dir;
}

test('init dry-run expõe explicação, recomendado e opção custom em cada pergunta', () => {
  const dir = makeRepo();
  try {
    const plan = analyzeProjectForInit(dir, {});
    assert.equal(plan.questions.length, 3);
    for (const q of plan.questions) {
      assert.ok(typeof q.explanation === 'string' && q.explanation.length > 40, q.id);
      assert.ok(q.options.some((o) => o.value === q.recommended), q.id);
      assert.ok(typeof q.recommendedReason === 'string' && q.recommendedReason.length > 10, q.id);
      const custom = q.options.find((o) => o.value === 'custom');
      assert.ok(custom, q.id);
      assert.equal(q.customField, `${q.id}_custom`);
      assert.ok(q.customFormat.includes('ID-UPPER-KEBAB'), q.id);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('answers custom válida gera a regra escrita pelo humano no ARCHITECTURE.md', () => {
  const dir = makeRepo();
  try {
    const plan = analyzeProjectForInit(dir, {
      answers: {
        data: 'custom',
        data_custom: '- `OFFLINE-FIRST` [hard]: O app funciona sem rede; sincronização só com consentimento explícito.',
      },
    });
    assert.ok(plan.architectureMarkdown.includes('`OFFLINE-FIRST` [hard]'));
    assert.ok(plan.architectureMarkdown.includes('O app funciona sem rede'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('answers custom inválida falha fail-closed', () => {
  const dir = makeRepo();
  try {
    assert.throws(
      () => analyzeProjectForInit(dir, { answers: { data: 'custom', data_custom: 'texto livre sem formato' } }),
      /invalid_init_answers/,
    );
    assert.throws(
      () => analyzeProjectForInit(dir, { answers: { data: 'custom' } }),
      /invalid_init_answers:data_custom_missing/,
    );
    assert.throws(
      () => analyzeProjectForInit(dir, {
        answers: {
          data: 'custom',
          data_custom: '- `MINHA-REGRA` [hard]: Dados locais.',
          dependencies: 'custom',
          dependencies_custom: '- `MINHA-REGRA` [default]: Sem dependências novas.',
        },
      }),
      /invalid_init_answers:duplicate_rule:MINHA-REGRA/,
    );
    // Texto customizado sem escolher "custom" não entra silenciosamente.
    assert.throws(
      () => analyzeProjectForInit(dir, { answers: { data: 'local-first', data_custom: '- `X` [hard]: Y.' } }),
      /invalid_init_answers:data_custom_without_custom/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('perguntas antigas sem custom continuam funcionando', () => {
  const dir = makeRepo();
  try {
    const plan = analyzeProjectForInit(dir, {
      answers: { data: 'local-first', dependencies: 'approval', boundaries: 'modular' },
    });
    assert.ok(plan.architectureMarkdown.includes('`LOCAL-FIRST` [hard]'));
    assert.ok(plan.architectureMarkdown.includes('`DEPENDENCY-APPROVAL` [default]'));
    assert.ok(plan.architectureMarkdown.includes('`MODULE-BOUNDARIES` [default]'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
