import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
const { slugify } = mod;

test('holdout: accents and combining marks fold to base letters', () => {
  assert.equal(slugify('Ação e Reação'), 'acao-e-reacao');
  assert.equal(slugify('Crème brûlée à São Paulo'), 'creme-brulee-a-sao-paulo');
  assert.equal(slugify('İstanbul'), 'istanbul');
  assert.equal(slugify('café'), 'cafe');
  assert.equal(slugify("L'été 2026!"), 'l-ete-2026');
});

test('holdout: non-decomposing letters transliterate in any case', () => {
  assert.equal(slugify('Straße'), 'strasse');
  assert.equal(slugify('Æsop e Œuvre'), 'aesop-e-oeuvre');
  assert.equal(slugify('Łódź'), 'lodz');
  assert.equal(slugify('Øresund'), 'oresund');
  assert.equal(slugify('Þingvellir'), 'thingvellir');
  assert.equal(slugify('Đakovo'), 'dakovo');
});

test('holdout: empty results fall back, fallback itself is slugified', () => {
  assert.equal(slugify(''), 'untitled');
  assert.equal(slugify('   !!!   '), 'untitled');
  assert.equal(slugify('🎉🎉'), 'untitled');
  assert.equal(slugify('你好世界'), 'untitled');
  assert.equal(slugify('!!!', { fallback: 'Sem Título' }), 'sem-titulo');
  assert.equal(slugify('!!!', { fallback: '***' }), 'untitled');
});

test('holdout: maxLength truncates at word boundaries without trailing hyphen', () => {
  assert.equal(slugify('hello beautiful world', { maxLength: 12 }), 'hello');
  assert.equal(slugify('hello-world-again', { maxLength: 11 }), 'hello-world');
  assert.equal(slugify('hello-world-again', { maxLength: 12 }), 'hello-world');
  assert.equal(slugify('abcdefghij', { maxLength: 4 }), 'abcd');
  assert.equal(slugify('curto', { maxLength: 20 }), 'curto');
  assert.ok(slugify('uma frase bem longa aqui', { maxLength: 9 }).length <= 9);
});

test('holdout: invalid inputs throw typed errors', () => {
  assert.throws(() => slugify(null), TypeError);
  assert.throws(() => slugify(42), TypeError);
  assert.throws(() => slugify('ok', { maxLength: 0 }), RangeError);
  assert.throws(() => slugify('ok', { maxLength: 2.5 }), RangeError);
  assert.throws(() => slugify('ok', { maxLength: Number.NaN }), RangeError);
});
