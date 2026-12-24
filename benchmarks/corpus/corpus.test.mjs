// Teste focal do corpus difícil. Entra na suíte completa (aegis:test) para o
// driver não apodrecer sem cobertura; isolado:
//   node --test benchmarks/corpus/corpus.test.mjs
// O baseline completo dos 30 casos é `node benchmarks/corpus/run_corpus.mjs`.

import assert from 'node:assert/strict';
import test from 'node:test';
import { CORPUS, STRATA, decisionFor, validateCorpus } from './corpus.mjs';
import { runCorpus, summarize } from './run_corpus.mjs';

test('AC-1: corpus válido, 30 casos, 3 por estrato', () => {
  assert.deepEqual(validateCorpus(), []);
  assert.equal(CORPUS.length, 30);
  for (const stratum of STRATA) {
    assert.equal(CORPUS.filter((c) => c.stratum === stratum).length, 3, stratum);
  }
});

test('AC-2: decisão dourada marca arquivo novo e cobre as edições', () => {
  const multi = CORPUS.find((c) => c.id === 'multi-cart-checkout');
  const decision = decisionFor(multi);
  assert.ok(decision.authorizedFiles.includes('src/cart-total.mjs:novo'));
  assert.ok(decision.authorizedFiles.includes('src/cart.mjs'));
  assert.equal(decision.authorizedFiles.length, Object.keys(multi.edits).length);
});

test('AC-3: validador pega título de teste divergente', () => {
  const broken = structuredClone(CORPUS);
  broken[0].scenarios[0][1] = 'título que não existe no teste';
  assert.ok(validateCorpus(broken).some((p) => p.includes('AC-1')));
});

test('AC-4: casos representativos fecham pelo protocolo', async () => {
  const picked = ['ambiguous-delete-semantics', 'security-token-compare', 'docs-faq-links']
    .map((id) => CORPUS.find((c) => c.id === id));
  const results = await runCorpus(picked, 3);
  for (const row of results) {
    assert.equal(row.closed, true, `${row.id}: ${JSON.stringify(row.errors)}`);
    assert.ok(row.turns >= 5 && row.protocolBytes > 0, row.id);
  }
  const summary = summarize(results);
  assert.equal(summary.closed, 3);
  assert.equal(summary.faultsRecovered, summary.faults);
});
