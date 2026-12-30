import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHunterMessages, parseHunterResponse, evaluateAmbiguity, HUNTER_OUTPUT_BUDGET, HUNTER_SYSTEM, defaultHunterModel } from './ambiguity_hunter.mjs';

test('beam default only when robot is not beam; anti-edge filter in prompt', () => {
  assert.equal(defaultHunterModel('qwen3.8-flash'), 'beam-contributor');
  assert.equal(defaultHunterModel('beam-contributor'), null);
  assert.match(HUNTER_SYSTEM, /ANTI-BORDA/);
});

test('messages carry demand+draft and 8192 budget constant', () => {
  const m = buildHunterMessages('array ordenado', { output: 'ordenado' });
  assert.match(m[1].content, /array ordenado/);
  assert.equal(HUNTER_OUTPUT_BUDGET, 8192);
});
test('silence parses to zero questions', () => {
  assert.deepEqual(parseHunterResponse('{"questions":[]}'), { ok: true, error: null, questions: [] });
});
test('questions capped at 2, options capped at 3', () => {
  const q = { field: 'f', question: 'ordem?', options: ['a', 'b', 'c', 'd'], why_material: 'muda saída' };
  const r = parseHunterResponse(JSON.stringify({ questions: [q, q, q] }));
  assert.equal(r.questions.length, 2);
  assert.equal(r.questions[0].options.length, 3);
});
test('empty/invalid fails open, never blocks', async () => {
  for (const bad of ['', 'not json', '{"x":1}']) {
    const r = await evaluateAmbiguity({ demand: 'd', draft: {}, callHunter: async () => bad });
    assert.equal(r.status, 'failed_open');
    assert.equal(r.ledger.status, 'failed_open');
    assert.deepEqual(r.questions, []);
  }
  const r = await evaluateAmbiguity({ demand: 'd', draft: {}, callHunter: async () => { throw new Error('provider down'); } });
  assert.equal(r.status, 'failed_open');
  assert.match(r.ledger.error, /provider down/);
});
test('asked and silent statuses with ledger latency', async () => {
  const asked = await evaluateAmbiguity({ demand: 'd', draft: {}, callHunter: async () => '{"questions":[{"field":"ordem","question":"qual ordem?","options":["alfabética","hierarquia"],"why_material":"saída"}]}' });
  assert.equal(asked.status, 'asked');
  assert.equal(asked.ledger.questionCount, 1);
  const silent = await evaluateAmbiguity({ demand: 'd', draft: {}, callHunter: async () => '{"questions":[]}' });
  assert.equal(silent.status, 'silent');
});
