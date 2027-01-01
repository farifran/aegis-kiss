import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHunterMessages, parseHunterResponse, filterHunterQuestions, evaluateAmbiguity, HUNTER_OUTPUT_BUDGET, HUNTER_SYSTEM, defaultHunterModel, summarizeHunterLedger } from './ambiguity_hunter.mjs';

test('beam default only when robot is not beam; anti-edge filter in prompt', () => {
  assert.equal(defaultHunterModel('qwen3.8-flash'), 'beam-contributor');
  assert.equal(defaultHunterModel('beam-contributor'), null);
  assert.match(HUNTER_SYSTEM, /ANTI-BORDA/);
});

test('messages carry demand+draft and 8192 budget constant', () => {
  const m = buildHunterMessages('array ordenado', { output: 'ordenado' });
  assert.match(m[1]?.content ?? '', /array ordenado/);
  assert.equal(HUNTER_OUTPUT_BUDGET, 8192);
});

test('silence parses to zero questions and zero dropped', () => {
  assert.deepEqual(parseHunterResponse('{"questions":[]}'), { ok: true, error: null, questions: [], droppedCount: 0 });
});

test('questions capped at 2, options capped at 3, distinct kept fully', () => {
  const mk = (t, opts) => ({ field: 'f', question: t, options: opts, why_material: 'muda saída' });
  const r = parseHunterResponse(JSON.stringify({ questions: [
    mk('qual ordem?', ['a', 'b', 'c', 'd']),
    mk('qual moeda?', ['brl', 'usd']),
    mk('quem decide?', ['fiscal', 'robô']),
  ] }));
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 2);
  assert.deepEqual(r.questions.map((q) => q.question), ['qual ordem?', 'qual moeda?']);
  assert.equal(r.questions[0]?.options.length, 3);
  assert.equal(r.droppedCount, 0); // cap overflow is not invalid/duplicate
});

test('invalid questions dropped: empty text, <2 options, options collapsing below 2', () => {
  const r = parseHunterResponse(JSON.stringify({ questions: [
    { field: 'f', question: '', options: ['a', 'b'] },
    { field: 'f', question: '   ', options: ['a', 'b'] },
    { field: 'f', question: 'ok?', options: ['só'] },
    { field: 'f', question: 'ok?', options: ['Alpha', 'áLPHA'] },
    { field: 'f', question: 'válida?', options: ['x', 'y'] },
  ] }));
  assert.equal(r.questions.length, 1);
  assert.equal(r.questions[0]?.question, 'válida?');
  assert.equal(r.droppedCount, 4);
});

test('duplicates by question text or option set keep the first occurrence', () => {
  const r = parseHunterResponse(JSON.stringify({ questions: [
    { field: 'a', question: 'Qual ordem?', options: ['asc', 'desc'] },
    { field: 'b', question: 'qual ÓRDÊM?', options: ['x', 'y'] },
    { field: 'c', question: 'outra coisa?', options: ['DESC', 'asc'] },
    { field: 'd', question: 'única?', options: ['m', 'n'] },
  ] }));
  assert.equal(r.questions.length, 2);
  assert.equal(r.questions[0]?.field, 'a'); // first occurrence wins
  assert.deepEqual(r.questions[0]?.options, ['asc', 'desc']); // first raw form kept
  assert.equal(r.questions[1]?.field, 'd');
  assert.equal(r.droppedCount, 2);
});

test('repeated options inside one question collapse to the first raw form', () => {
  const r = parseHunterResponse(JSON.stringify({ questions: [
    { field: 'f', question: 'qual?', options: ['Asc', 'desc', 'asc', 'DESC'] },
  ] }));
  assert.equal(r.questions.length, 1);
  assert.deepEqual(r.questions[0]?.options, ['Asc', 'desc']);
  assert.equal(r.droppedCount, 0);
});

test('filter tolerates junk entries without throwing', () => {
  const { questions, droppedCount } = filterHunterQuestions([null, 5, { question: 'ok?', options: ['a', 'b'] }]);
  assert.equal(questions.length, 1);
  assert.equal(droppedCount, 2);
});

test('all questions dropped -> silent, questionCount 0, ledger droppedCount', async () => {
  const r = await evaluateAmbiguity({
    demand: 'd', draft: {},
    callHunter: async () => JSON.stringify({ questions: [
      { field: 'f', question: '   ', options: ['a', 'b'] },
      { field: 'f', question: 'x?', options: ['só', 'SÓ'] },
    ] }),
  });
  assert.equal(r.status, 'silent');
  assert.equal(r.ledger.status, 'silent');
  assert.equal(r.ledger.questionCount, 0);
  assert.equal(r.ledger.droppedCount, 2);
  assert.deepEqual(r.questions, []);
});

test('asked keeps valid question while dropping duplicates, ledger records droppedCount', async () => {
  const r = await evaluateAmbiguity({
    demand: 'd', draft: {},
    callHunter: async () => JSON.stringify({ questions: [
      { field: 'ordem', question: 'qual ordem?', options: ['asc', 'desc'] },
      { field: 'ordem2', question: 'QUAL ORDEM?', options: ['desc', 'asc'] },
      { field: 'moeda', question: 'qual moeda?', options: ['brl', 'usd'], why_material: 'saída' },
    ] }),
  });
  assert.equal(r.status, 'asked');
  assert.equal(r.ledger.questionCount, 2);
  assert.equal(r.ledger.droppedCount, 1);
  assert.deepEqual(r.questions.map((q) => q.question), ['qual ordem?', 'qual moeda?']);
});

test('empty/invalid fails open, never blocks', async () => {
  for (const bad of ['', 'not json', '{"x":1}']) {
    const r = await evaluateAmbiguity({ demand: 'd', draft: {}, callHunter: async () => bad });
    assert.equal(r.status, 'failed_open');
    assert.equal(r.ledger.status, 'failed_open');
    assert.equal(r.ledger.droppedCount, 0);
    assert.deepEqual(r.questions, []);
  }
  const r = await evaluateAmbiguity({ demand: 'd', draft: {}, callHunter: async () => { throw new Error('provider down'); } });
  assert.equal(r.status, 'failed_open');
  assert.match(r.ledger?.error ?? '', /provider down/);
});

test('asked and silent statuses with ledger latency', async () => {
  const asked = await evaluateAmbiguity({ demand: 'd', draft: {}, callHunter: async () => '{"questions":[{"field":"ordem","question":"qual ordem?","options":["alfabética","hierarquia"],"why_material":"saída"}]}' });
  assert.equal(asked.status, 'asked');
  assert.equal(asked.ledger.questionCount, 1);
  assert.equal(asked.ledger.droppedCount, 0);
  assert.ok(typeof asked.ledger.latencyMs === 'number');
  const silent = await evaluateAmbiguity({ demand: 'd', draft: {}, callHunter: async () => '{"questions":[]}' });
  assert.equal(silent.status, 'silent');
  assert.equal(silent.ledger.questionCount, 0);
  assert.equal(silent.ledger.droppedCount, 0);
});

test('compact driver: complex ceiling 3, dimension dedupe, edge silence, ledger summary', async () => {
  const raw = JSON.stringify({ questions: [
    { field: 'ordem', question: 'qual ordem?', options: ['alfabetica', 'hierarquia'], why_material: 'saida' },
    { field: 'Ordem', question: 'ordem de novo?', options: ['a-z', 'peso'], why_material: 'saida' },
    { field: 'moeda', question: 'qual moeda?', options: ['BRL', 'USD'], why_material: 'total' },
    { field: 'prazo', question: 'prazo em dias uteis ou corridos?', options: ['uteis', 'corridos'], why_material: 'data' },
    { field: 'vazio', question: 'e se lista vazia?', options: ['erro', 'vazio'], why_material: 'borda' },
  ]});
  const r3 = await evaluateAmbiguity({ demand: 'ordenar e cobrar', draft: {}, maxQuestions: 3, callHunter: async () => raw });
  assert.equal(r3.questions.length, 3);
  assert.deepEqual(r3.questions.map(q => q.field), ['ordem', 'moeda', 'prazo']);
  assert.equal(r3.ledger.droppedCount, 2);
  const r2 = await evaluateAmbiguity({ demand: 'ordenar e cobrar', draft: {}, callHunter: async () => raw });
  assert.equal(r2.questions.length, 2);
  const silent = await evaluateAmbiguity({ demand: 'somar precos', draft: {}, callHunter: async () => '{"questions":[{"field":"n","question":"e se null?","options":["erro","zero"],"why_material":"borda"}]}' });
  assert.equal(silent.status, 'silent');
  assert.match(summarizeHunterLedger(silent), /hunter=silent/);
  assert.match(summarizeHunterLedger({ status: 'failed_open', questions: [], ledger: {} }), /hunter=failed_open/);
});

test('devil fixes: financiamento not NaN edge, stopword dedupe, cap normalized', async () => {
  const fin = await evaluateAmbiguity({ demand: 'comprar produto', draft: {}, callHunter: async () => '{"questions":[{"field":"pagamento","question":"financiamento: a vista ou parcelado?","options":["vista","parcelado"],"why_material":"total"}]}' });
  assert.equal(fin.status, 'asked');
  const cap = await evaluateAmbiguity({ demand: 'd', draft: {}, maxQuestions: 99, callHunter: async () => '{"questions":[]}' });
  assert.equal(cap.ledger.maxQuestions, 3);
  assert.match(buildHunterMessages('d', {}, 99)[0]?.content ?? '', /no máximo 3 perguntas/);
  const two = filterHunterQuestions([
    { field: 'saida', question: 'qual formato da saida?', options: ['json', 'texto'] },
    { field: 'saida', question: 'qual idioma da saida?', options: ['pt', 'es'] },
  ], { demand: 'gerar relatorio' });
  assert.equal(two.questions.length, 2);
});
