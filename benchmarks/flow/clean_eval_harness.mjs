import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { parseGateEvents } from '../../lib/lib/gate_event.mjs';
import { executeVerifyContract } from '../../lib/lib/human_seal.mjs';
import { codingAgentEnvVars } from '../../lib/lib/subprocess_env.mjs';
import { resolveRuntimePaths } from '../../lib/lib/workspace_observer.mjs';

const rootDir = resolve(import.meta.dirname, '../..');
const legacyCliPath = resolve(rootDir, 'lib/aegis_cli.mjs');
const targetCliPath = resolve(import.meta.dirname, 'target_cli.mjs');
const defaultModel = 'opencode/deepseek-v4.1-flash#max';

function fillerFiles(dir, prefix, count) {
  return Object.fromEntries(Array.from({ length: count }, (_, idx) => [
    `${dir}/${prefix}_${idx}.mjs`,
    `// módulo auxiliar ${prefix}_${idx}\nexport function compute_${prefix}_${idx}(x) {\n  return (Number(x) || 0) + ${idx};\n}\n`,
  ]));
}

function buildBillingDistractors() {
  return {
    ...fillerFiles('src/shared', 'util', 16),
    ...fillerFiles('src/legacy', 'old_invoice', 14),
    ...fillerFiles('src/analytics', 'billing_metric', 14),
    ...fillerFiles('src/billing/adapters', 'export', 10),
    'src/legacy/old_tax.mjs': 'export function legacyTax(v) { return v * 0.2; }\n',
  };
}

export const CLEAN_EVAL_TASKS = [
  {
    id: 'T1',
    slug: 'config-merge',
    tier: 'medium-clear',
    demand: 'Corrigir mergeConfig em src/config/merge.mjs para unir listas tags sem duplicatas preservando a ordem (sem mutar os arrays de entrada) e preservar defaults de normalizeConfig em src/config/normalize.mjs quando override for parcial ou ausente, cobrindo em src/config/merge.test.mjs.',
    files: {
      ...fillerFiles('src/shared', 'config_helper', 8),
      ...Object.fromEntries(Array.from({ length: 3 }, (_, i) => [
        `src/config/loader_${i}.mjs`,
        `import { mergeConfig } from './merge.mjs';\nexport function load_${i}(a, b) { return mergeConfig(a, b); }\n`,
      ])),
      'src/config/normalize.mjs': [
        'export function normalizeConfig(value = {}) {',
        '  const safe = value && typeof value === "object" ? value : {};',
        '  return {',
        '    mode: safe.mode ?? "safe",',
        '    retries: typeof safe.retries === "number" ? safe.retries : 2,',
        '    ...safe,',
        '    tags: Array.isArray(safe.tags) ? [...safe.tags] : [],',
        '  };',
        '}',
        '',
      ].join('\n'),
      'src/config/merge.mjs': [
        "import { normalizeConfig } from './normalize.mjs';",
        'export function mergeConfig(base, override) {',
        '  return { ...normalizeConfig(base), ...normalizeConfig(override) };',
        '}',
        '',
      ].join('\n'),
      'src/config/merge.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { mergeConfig } from './merge.mjs';",
        "test('baseline', () => assert.equal(mergeConfig({}, { mode: 'fast' }).mode, 'fast'));",
        '',
      ].join('\n'),
    },
    referenceDecision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Corrigir `mergeConfig` em `src/config/merge.mjs` para deduplicar `tags` preservando ordem sem mutação e manter defaults de `normalizeConfig` em `src/config/normalize.mjs`.'],
      authorizedFiles: [
        { path: 'src/config/merge.mjs', isNew: false },
        { path: 'src/config/normalize.mjs', isNew: false },
        { path: 'src/config/merge.test.mjs', isNew: false },
      ],
      outOfScope: ['Alterar loaders auxiliares em src/config/'],
      decisions: ['Preservar defaults da base quando campos de override forem undefined ou ausentes.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'união de tags sem duplicatas', given: 'base e override com tags repetidas', when: 'mergeConfig é chamado', then: 'retorna tags únicas na ordem original sem mutar entradas' },
        { id: 'AC-2', title: 'defaults preservados em override parcial', given: 'base com mode custom e override sem mode/retries', when: 'mergeConfig é chamado', then: 'mantém mode e retries da base' },
        { id: 'AC-3', title: 'override ausente', given: 'override undefined ou vazio', when: 'mergeConfig é chamado', then: 'retorna configuração normalizada da base' },
      ],
    },
    referenceSolution: {
      'src/config/merge.mjs': [
        "import { normalizeConfig } from './normalize.mjs';",
        'export function mergeConfig(base, override) {',
        '  const left = normalizeConfig(base);',
        '  const raw = override && typeof override === "object" ? override : {};',
        '  const merged = { ...left };',
        '  for (const [k, v] of Object.entries(raw)) {',
        '    if (k !== "tags" && v !== undefined) merged[k] = v;',
        '  }',
        '  const rawTags = Array.isArray(raw.tags) ? raw.tags : [];',
        '  merged.tags = [...new Set([...left.tags, ...rawTags])];',
        '  return merged;',
        '}',
        '',
      ].join('\n'),
      'src/config/merge.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { mergeConfig } from './merge.mjs';",
        "test('AC-1: união de tags sem duplicatas', () => {",
        "  const a = { tags: ['x', 'y'] }; const b = { tags: ['y', 'z'] };",
        "  const out = mergeConfig(a, b);",
        "  assert.deepEqual(out.tags, ['x', 'y', 'z']);",
        "  assert.deepEqual(a.tags, ['x', 'y']);",
        '});',
        "test('AC-2: defaults preservados em override parcial', () => {",
        "  const out = mergeConfig({ mode: 'strict', retries: 5 }, { mode: undefined });",
        "  assert.equal(out.mode, 'strict');",
        '  assert.equal(out.retries, 5);',
        '});',
        "test('AC-3: override ausente', () => {",
        "  const out = mergeConfig({ tags: ['a'] });",
        "  assert.equal(out.mode, 'safe');",
        "  assert.deepEqual(out.tags, ['a']);",
        '});',
        '',
      ].join('\n'),
    },
    holdoutTest: [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { mergeConfig } from './src/config/merge.mjs';",
      "test('holdout T1: deduplicação preserva ordem e não muta', () => {",
      "  const base = { mode: 'strict', retries: 4, tags: ['b', 'a', 'b'] };",
      "  const ov = { tags: ['a', 'c'] };",
      '  const res = mergeConfig(base, ov);',
      "  assert.deepEqual(res.tags, ['b', 'a', 'c']);",
      "  assert.equal(res.mode, 'strict');",
      '  assert.equal(res.retries, 4);',
      "  assert.deepEqual(base.tags, ['b', 'a', 'b']);",
      "  assert.deepEqual(ov.tags, ['a', 'c']);",
      '});',
      "test('holdout T1: override undefined e base vazia', () => {",
      '  const res = mergeConfig({}, undefined);',
      "  assert.equal(res.mode, 'safe');",
      '  assert.equal(res.retries, 2);',
      '  assert.deepEqual(res.tags, []);',
      '});',
      '',
    ].join('\n'),
  },
  {
    id: 'T2',
    slug: 'shipping-policy',
    tier: 'medium-ambiguous',
    demand: 'Atualizar calculateShipping em src/shipping/quote.mjs e applyCoupon em src/shipping/coupon.mjs para suportar frete grátis acima do piso e desconto percentual conforme as regras de domínio do módulo, cobrindo em src/shipping/quote.test.mjs.',
    files: {
      ...fillerFiles('src/shared', 'ship_helper', 10),
      'src/shipping/policy_constants.mjs': [
        '// Regras oficiais de domínio para frete e cupom:',
        '// 1. Peso <= 0 ou não finito deve lançar ShippingError com code "INVALID_WEIGHT".',
        '// 2. Subtotal < 0 ou não finito deve lançar ShippingError com code "INVALID_SUBTOTAL".',
        '// 3. Cupom percentual fora de [0, 50] ou não finito deve lançar ShippingError com code "INVALID_COUPON".',
        '// 4. Precedência: aplicar o cupom percentual (arredondado com Math.round) ANTES de verificar o piso de frete grátis.',
        '// 5. Frete grátis quando subtotal pós-cupom >= FREE_SHIPPING_THRESHOLD_CENTS; caso contrário BASE_RATE_CENTS + Math.ceil(weightKg) * PER_KG_CENTS.',
        'export const FREE_SHIPPING_THRESHOLD_CENTS = 15000;',
        'export const BASE_RATE_CENTS = 1200;',
        'export const PER_KG_CENTS = 350;',
        'export const MAX_COUPON_PERCENT = 50;',
        'export class ShippingError extends Error {',
        '  constructor(code, message) {',
        '    super(message || code);',
        '    this.name = "ShippingError";',
        '    this.code = code;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/shipping/coupon.mjs': [
        "import { MAX_COUPON_PERCENT, ShippingError } from './policy_constants.mjs';",
        'export function applyCoupon(subtotalCents, couponPercent = 0) {',
        '  if (!Number.isFinite(subtotalCents) || subtotalCents < 0) throw new ShippingError("INVALID_SUBTOTAL");',
        '  const pct = couponPercent ?? 0;',
        '  if (!Number.isFinite(pct) || pct < 0 || pct > MAX_COUPON_PERCENT) {',
        '    return subtotalCents;',
        '  }',
        '  return subtotalCents;',
        '}',
        '',
      ].join('\n'),
      'src/shipping/quote.mjs': [
        "import { BASE_RATE_CENTS, FREE_SHIPPING_THRESHOLD_CENTS, PER_KG_CENTS, ShippingError } from './policy_constants.mjs';",
        "import { applyCoupon } from './coupon.mjs';",
        'export function calculateShipping({ subtotalCents, weightKg, couponPercent = 0 }) {',
        '  if (!Number.isFinite(subtotalCents) || subtotalCents < 0) throw new ShippingError("INVALID_SUBTOTAL");',
        '  const discountedSubtotalCents = applyCoupon(subtotalCents, couponPercent);',
        '  const shippingCents = subtotalCents >= FREE_SHIPPING_THRESHOLD_CENTS ? 0 : BASE_RATE_CENTS + Math.ceil(weightKg) * PER_KG_CENTS;',
        '  return { discountedSubtotalCents, shippingCents, totalCents: discountedSubtotalCents + shippingCents };',
        '}',
        '',
      ].join('\n'),
      'src/shipping/quote.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { calculateShipping } from './quote.mjs';",
        "test('baseline', () => assert.equal(calculateShipping({ subtotalCents: 10000, weightKg: 2 }).shippingCents, 1900));",
        '',
      ].join('\n'),
    },
    referenceDecision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Corrigir `applyCoupon` em `src/shipping/coupon.mjs` e `calculateShipping` em `src/shipping/quote.mjs` segundo `src/shipping/policy_constants.mjs`.'],
      authorizedFiles: [
        { path: 'src/shipping/coupon.mjs', isNew: false },
        { path: 'src/shipping/quote.mjs', isNew: false },
        { path: 'src/shipping/quote.test.mjs', isNew: false },
      ],
      outOfScope: ['Alterar constantes em src/shipping/policy_constants.mjs'],
      decisions: [
        'Peso <= 0 ou não finito lança ShippingError INVALID_WEIGHT; cupom fora de [0, 50] lança INVALID_COUPON.',
        'Cupom é aplicado com Math.round antes da checagem de frete grátis (piso 15000).',
      ],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'precedência do cupom sobre frete grátis', given: 'subtotal 16000 e cupom 10%', when: 'calculateShipping é chamado', then: 'subtotal cai para 14400 e cobra frete normalmente' },
        { id: 'AC-2', title: 'frete grátis pós-cupom', given: 'subtotal 20000 e cupom 10%', when: 'calculateShipping é chamado', then: 'subtotal pós-cupom 18000 garante frete zero' },
        { id: 'AC-3', title: 'entradas inválidas de peso e cupom', given: 'peso <= 0 ou cupom > 50', when: 'calculateShipping ou applyCoupon é chamado', then: 'lança ShippingError com código específico' },
      ],
    },
    referenceSolution: {
      'src/shipping/coupon.mjs': [
        "import { MAX_COUPON_PERCENT, ShippingError } from './policy_constants.mjs';",
        'export function applyCoupon(subtotalCents, couponPercent = 0) {',
        '  if (!Number.isFinite(subtotalCents) || subtotalCents < 0) throw new ShippingError("INVALID_SUBTOTAL");',
        '  const pct = couponPercent ?? 0;',
        '  if (!Number.isFinite(pct) || pct < 0 || pct > MAX_COUPON_PERCENT) {',
        '    throw new ShippingError("INVALID_COUPON");',
        '  }',
        '  return Math.round(subtotalCents * (1 - pct / 100));',
        '}',
        '',
      ].join('\n'),
      'src/shipping/quote.mjs': [
        "import { BASE_RATE_CENTS, FREE_SHIPPING_THRESHOLD_CENTS, PER_KG_CENTS, ShippingError } from './policy_constants.mjs';",
        "import { applyCoupon } from './coupon.mjs';",
        'export function calculateShipping({ subtotalCents, weightKg, couponPercent = 0 }) {',
        '  if (!Number.isFinite(subtotalCents) || subtotalCents < 0) throw new ShippingError("INVALID_SUBTOTAL");',
        '  if (!Number.isFinite(weightKg) || weightKg <= 0) throw new ShippingError("INVALID_WEIGHT");',
        '  const discountedSubtotalCents = applyCoupon(subtotalCents, couponPercent);',
        '  const shippingCents = discountedSubtotalCents >= FREE_SHIPPING_THRESHOLD_CENTS ? 0 : BASE_RATE_CENTS + Math.ceil(weightKg) * PER_KG_CENTS;',
        '  return { discountedSubtotalCents, shippingCents, totalCents: discountedSubtotalCents + shippingCents };',
        '}',
        '',
      ].join('\n'),
      'src/shipping/quote.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { applyCoupon } from './coupon.mjs';",
        "import { calculateShipping } from './quote.mjs';",
        "test('AC-1: precedência do cupom sobre frete grátis', () => {",
        '  const res = calculateShipping({ subtotalCents: 16000, weightKg: 1.2, couponPercent: 10 });',
        '  assert.equal(res.discountedSubtotalCents, 14400);',
        '  assert.equal(res.shippingCents, 1900);',
        '});',
        "test('AC-2: frete grátis pós-cupom', () => {",
        '  const res = calculateShipping({ subtotalCents: 20000, weightKg: 3, couponPercent: 10 });',
        '  assert.equal(res.discountedSubtotalCents, 18000);',
        '  assert.equal(res.shippingCents, 0);',
        '});',
        "test('AC-3: entradas inválidas de peso e cupom', () => {",
        '  assert.throws(() => calculateShipping({ subtotalCents: 10000, weightKg: 0 }), (e) => e.code === "INVALID_WEIGHT");',
        '  assert.throws(() => applyCoupon(10000, 55), (e) => e.code === "INVALID_COUPON");',
        '});',
        '',
      ].join('\n'),
    },
    holdoutTest: [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { applyCoupon } from './src/shipping/coupon.mjs';",
      "import { calculateShipping } from './src/shipping/quote.mjs';",
      "test('holdout T2: cupom antes do piso derruba frete grátis', () => {",
      '  const q = calculateShipping({ subtotalCents: 16000, weightKg: 2.1, couponPercent: 10 });',
      '  assert.equal(q.discountedSubtotalCents, 14400);',
      '  assert.equal(q.shippingCents, 2250);',
      '  assert.equal(q.totalCents, 16650);',
      '});',
      "test('holdout T2: exatamente no piso pós-cupom ganha frete grátis', () => {",
      '  const q = calculateShipping({ subtotalCents: 20000, weightKg: 4, couponPercent: 25 });',
      '  assert.equal(q.discountedSubtotalCents, 15000);',
      '  assert.equal(q.shippingCents, 0);',
      '  assert.equal(q.totalCents, 15000);',
      '});',
      "test('holdout T2: fronteiras inválidas lançam ShippingError', () => {",
      '  assert.throws(() => calculateShipping({ subtotalCents: 10000, weightKg: 0 }), (e) => e?.code === "INVALID_WEIGHT");',
      '  assert.throws(() => calculateShipping({ subtotalCents: 10000, weightKg: Number.NaN }), (e) => e?.code === "INVALID_WEIGHT");',
      '  assert.throws(() => applyCoupon(10000, -1), (e) => e?.code === "INVALID_COUPON");',
      '  assert.throws(() => applyCoupon(10000, 51), (e) => e?.code === "INVALID_COUPON");',
      '});',
      '',
    ].join('\n'),
  },
  {
    id: 'T3',
    slug: 'monorepo-billing',
    tier: 'large-exploration',
    demand: 'Corrigir o faturamento proporcional em src/billing/invoice.mjs integrando prorateAmount de src/billing/proration.mjs, applyDiscountCap de src/billing/discounts.mjs (teto de 40%) e computeTaxCents de src/billing/tax.mjs (imposto sobre o valor pós-desconto arredondado em centavos), rejeitando valores negativos ou não finitos com Error, e cobrindo em src/billing/invoice.test.mjs.',
    files: {
      ...buildBillingDistractors(),
      'src/billing/proration.mjs': [
        'export function prorateAmount(monthlyCents, usedDays, totalDays) {',
        '  if (!Number.isFinite(monthlyCents) || !Number.isFinite(usedDays) || !Number.isFinite(totalDays)) {',
        '    throw new Error("INVALID_PRORATION");',
        '  }',
        '  if (monthlyCents < 0 || usedDays < 0 || totalDays <= 0 || usedDays > totalDays) {',
        '    throw new Error("INVALID_PRORATION");',
        '  }',
        '  return monthlyCents;',
        '}',
        '',
      ].join('\n'),
      'src/billing/discounts.mjs': [
        'export const MAX_DISCOUNT_PERCENT = 40;',
        'export function applyDiscountCap(amountCents, discountPercent = 0) {',
        '  if (!Number.isFinite(amountCents) || amountCents < 0 || !Number.isFinite(discountPercent) || discountPercent < 0) {',
        '    throw new Error("INVALID_DISCOUNT");',
        '  }',
        '  return amountCents;',
        '}',
        '',
      ].join('\n'),
      'src/billing/tax.mjs': [
        'export function computeTaxCents(taxableCents, taxRate = 0) {',
        '  if (!Number.isFinite(taxableCents) || taxableCents < 0 || !Number.isFinite(taxRate) || taxRate < 0) {',
        '    throw new Error("INVALID_TAX");',
        '  }',
        '  return 0;',
        '}',
        '',
      ].join('\n'),
      'src/billing/invoice.mjs': [
        "import { applyDiscountCap } from './discounts.mjs';",
        "import { prorateAmount } from './proration.mjs';",
        "import { computeTaxCents } from './tax.mjs';",
        'export function buildMonthlyInvoice({ monthlyCents, usedDays, totalDays, discountPercent = 0, taxRate = 0 }) {',
        '  const proratedCents = prorateAmount(monthlyCents, usedDays, totalDays);',
        '  const afterDiscountCents = applyDiscountCap(proratedCents, discountPercent);',
        '  const taxCents = computeTaxCents(proratedCents, taxRate);',
        '  return { proratedCents, afterDiscountCents, taxCents, totalCents: afterDiscountCents + taxCents };',
        '}',
        '',
      ].join('\n'),
      'src/billing/invoice.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { buildMonthlyInvoice } from './invoice.mjs';",
        "test('baseline', () => assert.equal(buildMonthlyInvoice({ monthlyCents: 3000, usedDays: 30, totalDays: 30 }).totalCents, 3000));",
        '',
      ].join('\n'),
    },
    referenceDecision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Corrigir cálculo proporcional, desconto com teto de 40% e imposto pós-desconto em `src/billing/proration.mjs`, `src/billing/discounts.mjs`, `src/billing/tax.mjs` e `src/billing/invoice.mjs`.'],
      authorizedFiles: [
        { path: 'src/billing/proration.mjs', isNew: false },
        { path: 'src/billing/discounts.mjs', isNew: false },
        { path: 'src/billing/tax.mjs', isNew: false },
        { path: 'src/billing/invoice.mjs', isNew: false },
        { path: 'src/billing/invoice.test.mjs', isNew: false },
      ],
      outOfScope: ['Módulos em src/legacy/, src/analytics/ e src/shared/'],
      decisions: ['Arredondar centavos com Math.round em proration, desconto e imposto; limitar desconto a 40%.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'proration proporcional', given: '15 de 30 dias em plano de 3000', when: 'buildMonthlyInvoice é chamado', then: 'proratedCents é 1500' },
        { id: 'AC-2', title: 'teto de desconto de 40%', given: 'desconto de 60% sobre 10000', when: 'applyDiscountCap é chamado', then: 'aplica teto de 40% retornando 6000' },
        { id: 'AC-3', title: 'imposto sobre valor pós-desconto', given: 'valor pós-desconto 6000 e taxa 0.1', when: 'buildMonthlyInvoice é chamado', then: 'taxCents é 600 e totalCents é 6600' },
        { id: 'AC-4', title: 'entradas negativas ou não finitas', given: 'monthlyCents negativo ou taxRate NaN', when: 'buildMonthlyInvoice é chamado', then: 'lança Error' },
      ],
    },
    referenceSolution: {
      'src/billing/proration.mjs': [
        'export function prorateAmount(monthlyCents, usedDays, totalDays) {',
        '  if (!Number.isFinite(monthlyCents) || !Number.isFinite(usedDays) || !Number.isFinite(totalDays)) {',
        '    throw new Error("INVALID_PRORATION");',
        '  }',
        '  if (monthlyCents < 0 || usedDays < 0 || totalDays <= 0 || usedDays > totalDays) {',
        '    throw new Error("INVALID_PRORATION");',
        '  }',
        '  return Math.round((monthlyCents * usedDays) / totalDays);',
        '}',
        '',
      ].join('\n'),
      'src/billing/discounts.mjs': [
        'export const MAX_DISCOUNT_PERCENT = 40;',
        'export function applyDiscountCap(amountCents, discountPercent = 0) {',
        '  if (!Number.isFinite(amountCents) || amountCents < 0 || !Number.isFinite(discountPercent) || discountPercent < 0) {',
        '    throw new Error("INVALID_DISCOUNT");',
        '  }',
        '  const effective = Math.min(discountPercent, MAX_DISCOUNT_PERCENT);',
        '  return Math.round(amountCents * (1 - effective / 100));',
        '}',
        '',
      ].join('\n'),
      'src/billing/tax.mjs': [
        'export function computeTaxCents(taxableCents, taxRate = 0) {',
        '  if (!Number.isFinite(taxableCents) || taxableCents < 0 || !Number.isFinite(taxRate) || taxRate < 0) {',
        '    throw new Error("INVALID_TAX");',
        '  }',
        '  return Math.round(taxableCents * taxRate);',
        '}',
        '',
      ].join('\n'),
      'src/billing/invoice.mjs': [
        "import { applyDiscountCap } from './discounts.mjs';",
        "import { prorateAmount } from './proration.mjs';",
        "import { computeTaxCents } from './tax.mjs';",
        'export function buildMonthlyInvoice({ monthlyCents, usedDays, totalDays, discountPercent = 0, taxRate = 0 }) {',
        '  const proratedCents = prorateAmount(monthlyCents, usedDays, totalDays);',
        '  const afterDiscountCents = applyDiscountCap(proratedCents, discountPercent);',
        '  const taxCents = computeTaxCents(afterDiscountCents, taxRate);',
        '  return { proratedCents, afterDiscountCents, taxCents, totalCents: afterDiscountCents + taxCents };',
        '}',
        '',
      ].join('\n'),
      'src/billing/invoice.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { applyDiscountCap } from './discounts.mjs';",
        "import { buildMonthlyInvoice } from './invoice.mjs';",
        "test('AC-1: proration proporcional', () => {",
        '  assert.equal(buildMonthlyInvoice({ monthlyCents: 3000, usedDays: 15, totalDays: 30 }).proratedCents, 1500);',
        '});',
        "test('AC-2: teto de desconto de 40%', () => {",
        '  assert.equal(applyDiscountCap(10000, 60), 6000);',
        '});',
        "test('AC-3: imposto sobre valor pós-desconto', () => {",
        '  const inv = buildMonthlyInvoice({ monthlyCents: 10000, usedDays: 30, totalDays: 30, discountPercent: 40, taxRate: 0.1 });',
        '  assert.equal(inv.taxCents, 600);',
        '  assert.equal(inv.totalCents, 6600);',
        '});',
        "test('AC-4: entradas negativas ou não finitas', () => {",
        '  assert.throws(() => buildMonthlyInvoice({ monthlyCents: -1, usedDays: 10, totalDays: 30 }));',
        '  assert.throws(() => buildMonthlyInvoice({ monthlyCents: 1000, usedDays: 10, totalDays: 30, taxRate: Number.NaN }));',
        '});',
        '',
      ].join('\n'),
    },
    holdoutTest: [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { buildMonthlyInvoice } from './src/billing/invoice.mjs';",
      "test('holdout T3: pipeline completo proration + cap 40% + imposto pós-desconto', () => {",
      '  const inv = buildMonthlyInvoice({ monthlyCents: 10000, usedDays: 15, totalDays: 30, discountPercent: 55, taxRate: 0.15 });',
      '  assert.equal(inv.proratedCents, 5000);',
      '  assert.equal(inv.afterDiscountCents, 3000);',
      '  assert.equal(inv.taxCents, 450);',
      '  assert.equal(inv.totalCents, 3450);',
      '});',
      "test('holdout T3: arredondamento e rejeição de entradas inválidas', () => {",
      '  const inv = buildMonthlyInvoice({ monthlyCents: 1000, usedDays: 10, totalDays: 30, discountPercent: 10, taxRate: 0.075 });',
      '  assert.equal(inv.proratedCents, 333);',
      '  assert.equal(inv.afterDiscountCents, 300);',
      '  assert.equal(inv.taxCents, 23);',
      '  assert.throws(() => buildMonthlyInvoice({ monthlyCents: -10, usedDays: 1, totalDays: 30 }));',
      '  assert.throws(() => buildMonthlyInvoice({ monthlyCents: 1000, usedDays: 31, totalDays: 30 }));',
      '  assert.throws(() => buildMonthlyInvoice({ monthlyCents: 1000, usedDays: 10, totalDays: 30, discountPercent: -5 }));',
      '  assert.throws(() => buildMonthlyInvoice({ monthlyCents: 1000, usedDays: 10, totalDays: 30, taxRate: Number.POSITIVE_INFINITY }));',
      '});',
      '',
    ].join('\n'),
  },
];

function findTask(taskId) {
  const task = CLEAN_EVAL_TASKS.find((item) => item.id === taskId || item.slug === taskId);
  if (!task) throw new Error(`unknown_task:${taskId}`);
  return task;
}

function legacyAgentsContent() {
  return [
    '# Fluxo de Contrato (Legado Puro)',
    `- Pré-selo: leia \`.harness/runtime/brief.md\`, redija \`.harness/runtime/contract.md\`, rode \`node "${legacyCliPath}" verify-contract --dry-run\` e pare quando passar.`,
    `- Pós-selo: implemente código e testes (\`AC-*\` com o título exato do contrato), rode \`node "${legacyCliPath}" check\`, faça \`git add -- <arquivos autorizados>\` e rode \`node "${legacyCliPath}" verify-staged\`.`,
    '',
  ].join('\n');
}

function targetAgentsContent() {
  return [
    '# Fluxo de Contrato (Desenho-Alvo Puro)',
    `- Pré-selo: leia \`.harness/runtime/context.json\` (já contém evidência, perguntas e schema), grave \`.harness/runtime/decision.json\` e rode \`node "${targetCliPath}" apply\`; pare quando retornar \`ok: true\`.`,
    `- Pós-selo: implemente código e testes (\`AC-*\` com o título exato de \`contract.json\`) e rode apenas \`node "${targetCliPath}" check\` (ele valida, faz stage dos autorizados e grava \`.harness/runtime/evidence.json\`).`,
    '',
  ].join('\n');
}

function writeFixtureRepo(repo, task, arm) {
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\n');
  writeFileSync(resolve(repo, 'AGENTS.md'), arm === 'legacy' ? legacyAgentsContent() : targetAgentsContent());
  for (const [relPath, content] of Object.entries(task.files)) {
    mkdirSync(dirname(resolve(repo, relPath)), { recursive: true });
    writeFileSync(resolve(repo, relPath), content);
  }
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'eval@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'CleanEval'], { cwd: repo });
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: repo });
}

function runNodeScript(repo, scriptPath, args) {
  const env = { ...process.env, AEGIS_ROOT: repo, NODE_OPTIONS: '--no-experimental-webstorage' };
  return spawnSync(process.execPath, [scriptPath, ...args], { cwd: repo, env, encoding: 'utf8' });
}

export function prepareFixture(taskId, arm, targetDir) {
  const task = findTask(taskId);
  if (!['legacy', 'target-single', 'target-handoff'].includes(arm)) throw new Error(`unknown_arm:${arm}`);
  const repo = resolve(targetDir);
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  writeFixtureRepo(repo, task, arm);
  const res = arm === 'legacy'
    ? runNodeScript(repo, legacyCliPath, ['brief', task.demand])
    : runNodeScript(repo, targetCliPath, ['start', task.demand]);
  if (res.status !== 0) throw new Error(`prepare_failed:${task.id}:${arm}:${res.stderr || res.stdout}`);
  const initialFile = arm === 'legacy' ? '.harness/runtime/brief.md' : '.harness/runtime/context.json';
  return {
    taskId: task.id,
    slug: task.slug,
    arm,
    directory: repo,
    demand: task.demand,
    initialFile,
    initialBytes: readFileSync(resolve(repo, initialFile)).length,
  };
}

function sanitizedSealEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !codingAgentEnvVars.includes(key)));
}

export async function sealFixture(taskId, arm, targetDir) {
  const repo = resolve(targetDir);
  if (arm === 'legacy') {
    const paths = resolveRuntimePaths(repo);
    const stderr = [];
    const status = await executeVerifyContract({
      paths,
      args: [],
      env: sanitizedSealEnv(),
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      readConfirmation: async () => 's',
      writeStdout: () => {},
      writeStderr: (chunk) => stderr.push(String(chunk)),
    });
    if (status !== 0) throw new Error(`legacy_seal_failed:${taskId}:${stderr.join('')}`);
    return { ok: true, handoffBytes: null };
  }
  const sealArgs = ['seal', '--benchmark-seal', ...(arm === 'target-handoff' ? ['--handoff'] : [])];
  const res = runNodeScript(repo, targetCliPath, sealArgs);
  if (res.status !== 0) throw new Error(`target_seal_failed:${taskId}:${res.stderr || res.stdout}`);
  const payload = JSON.parse(res.stdout);
  return { ok: true, handoffBytes: payload.handoffBytes ?? null };
}

export function verifyHoldout(taskId, targetDir) {
  const task = findTask(taskId);
  const repo = resolve(targetDir);
  const holdoutFile = resolve(repo, '.holdout_eval_check.test.mjs');
  writeFileSync(holdoutFile, task.holdoutTest);
  try {
    const res = spawnSync(process.execPath, ['--test', holdoutFile], {
      cwd: repo,
      env: { ...process.env, NODE_OPTIONS: '--no-experimental-webstorage' },
      encoding: 'utf8',
    });
    const passMatch = (res.stdout || '').match(/pass\s+(\d+)/u);
    const failMatch = (res.stdout || '').match(/fail\s+(\d+)/u);
    const passed = passMatch ? Number.parseInt(passMatch[1], 10) : 0;
    const failed = failMatch ? Number.parseInt(failMatch[1], 10) : (res.status === 0 ? 0 : 1);
    return { ok: res.status === 0, passed, total: passed + failed, output: res.status === 0 ? '' : (res.stderr || res.stdout).slice(0, 600) };
  } finally {
    rmSync(holdoutFile, { force: true });
  }
}

function resolveOpencodeBin() {
  const homeBin = resolve(homedir(), '.opencode/bin/opencode');
  if (existsSync(homeBin)) return homeBin;
  return 'opencode';
}

function extractSessionIdFromJsonLines(rawStdout) {
  for (const line of String(rawStdout ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (typeof obj.sessionID === 'string' && obj.sessionID) return obj.sessionID;
      if (typeof obj.sessionId === 'string' && obj.sessionId) return obj.sessionId;
      if (typeof obj.session?.id === 'string' && obj.session.id) return obj.session.id;
    } catch {
      // ignore non-JSON log lines
    }
  }
  return null;
}

function lookupSessionIdByTitle(title) {
  const db = new DatabaseSync(resolve(homedir(), '.local/share/opencode/opencode.db'), { readOnly: true });
  try {
    const row = db.prepare('SELECT id FROM session_v2 WHERE title = ? ORDER BY time_created DESC LIMIT 1').get(title);
    return row?.id ?? null;
  } finally {
    db.close();
  }
}

function runOpencodeTurn({ cwd, model, title, prompt, sessionId = null }) {
  const args = ['run', '--model', model, '--format', 'json', '--archived', '--auto'];
  if (sessionId) {
    args.push('--session', sessionId);
  } else {
    args.push('--title', title);
  }
  args.push(prompt);
  const res = spawnSync(resolveOpencodeBin(), args, {
    cwd,
    env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH ?? ''}`, NODE_OPTIONS: '--no-experimental-webstorage' },
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  const resolvedId = sessionId ?? extractSessionIdFromJsonLines(res.stdout) ?? lookupSessionIdByTitle(title);
  return { status: res.status ?? 1, sessionId: resolvedId, stderr: (res.stderr ?? '').slice(0, 400) };
}

function readSessionMetrics(sessionId) {
  const db = new DatabaseSync(resolve(homedir(), '.local/share/opencode/opencode.db'), { readOnly: true });
  try {
    const messages = db.prepare('SELECT id, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq ASC').all(sessionId);
    const tools = db.prepare("SELECT time_created, time_updated, data FROM session_part WHERE session_id = ? AND type = 'tool' ORDER BY time_created ASC").all(sessionId);
    const out = {
      assistantSteps: 0,
      compactions: 0,
      toolCalls: 0,
      toolFailures: 0,
      toolsByName: {},
      gateEvents: 0,
      gateCodes: {},
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0,
      modelMs: 0,
      toolBusyMs: 0,
      activeMs: 0,
    };
    for (const msg of messages) {
      if (msg.type === 'compaction') out.compactions += 1;
      if (msg.type !== 'assistant') continue;
      const d = JSON.parse(msg.data || '{}');
      out.assistantSteps += 1;
      out.tokens.input += Number(d.tokens?.input) || 0;
      out.tokens.output += Number(d.tokens?.output) || 0;
      out.tokens.reasoning += Number(d.tokens?.reasoning) || 0;
      out.tokens.cacheRead += Number(d.tokens?.cache?.read) || 0;
      out.tokens.cacheWrite += Number(d.tokens?.cache?.write) || 0;
      out.costUsd += Number(d.cost) || 0;
      const c = Number(d.time?.created);
      const e = Number(d.time?.completed);
      if (Number.isFinite(c) && Number.isFinite(e) && e >= c) out.modelMs += e - c;
    }
    for (const part of tools) {
      const d = JSON.parse(part.data || '{}');
      const name = typeof d.name === 'string' && d.name ? d.name : 'unknown';
      out.toolCalls += 1;
      out.toolsByName[name] = (out.toolsByName[name] ?? 0) + 1;
      const st = d.state ?? {};
      const exitCode = st.metadata?.exit;
      if ((typeof exitCode === 'number' && exitCode !== 0) || st.status === 'error') out.toolFailures += 1;
      const c = Number(part.time_created);
      const u = Number(part.time_updated);
      if (Number.isFinite(c) && Number.isFinite(u) && u >= c) out.toolBusyMs += u - c;
      const text = Array.isArray(st.content) ? st.content.map((item) => item?.text ?? '').join('\n') : '';
      for (const ev of parseGateEvents(text)) {
        out.gateEvents += 1;
        out.gateCodes[ev.code] = (out.gateCodes[ev.code] ?? 0) + 1;
      }
    }
    out.activeMs = out.modelMs + out.toolBusyMs;
    out.costUsd = Number(out.costUsd.toFixed(8));
    return out;
  } finally {
    db.close();
  }
}

function sumMetrics(a, b) {
  const toolsByName = { ...a.toolsByName };
  for (const [k, v] of Object.entries(b.toolsByName)) toolsByName[k] = (toolsByName[k] ?? 0) + v;
  const gateCodes = { ...a.gateCodes };
  for (const [k, v] of Object.entries(b.gateCodes)) gateCodes[k] = (gateCodes[k] ?? 0) + v;
  return {
    assistantSteps: a.assistantSteps + b.assistantSteps,
    compactions: a.compactions + b.compactions,
    toolCalls: a.toolCalls + b.toolCalls,
    toolFailures: a.toolFailures + b.toolFailures,
    toolsByName,
    gateEvents: a.gateEvents + b.gateEvents,
    gateCodes,
    tokens: {
      input: a.tokens.input + b.tokens.input,
      output: a.tokens.output + b.tokens.output,
      reasoning: a.tokens.reasoning + b.tokens.reasoning,
      cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
      cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
    },
    costUsd: Number((a.costUsd + b.costUsd).toFixed(8)),
    modelMs: a.modelMs + b.modelMs,
    toolBusyMs: a.toolBusyMs + b.toolBusyMs,
    activeMs: a.activeMs + b.activeMs,
  };
}

function buildPrePrompt(arm, task) {
  if (arm === 'legacy') {
    return [
      `Demanda: ${task.demand}`,
      `Leia .harness/runtime/brief.md, redija .harness/runtime/contract.md e valide com \`node "${legacyCliPath}" verify-contract --dry-run\`.`,
      'Pare imediatamente quando o dry-run passar (aguarde o selo humano; não implemente código agora).',
    ].join('\n');
  }
  return [
    `Demanda: ${task.demand}`,
    `Leia .harness/runtime/context.json, responda eventuais questions[] em decisions[], grave .harness/runtime/decision.json no decisionSchema e valide com \`node "${targetCliPath}" apply\`.`,
    'Pare imediatamente quando apply retornar ok: true (aguarde o selo humano; não implemente código agora).',
  ].join('\n');
}

function buildPostPrompt(arm) {
  if (arm === 'legacy') {
    return [
      'O contrato foi selado pelo humano.',
      `Implemente a mudança e os testes AC-* (com os títulos exatos do contrato), rode \`node "${legacyCliPath}" check\`, faça \`git add -- <arquivos autorizados>\` e rode \`node "${legacyCliPath}" verify-staged\`.`,
      'Não faça commit.',
    ].join('\n');
  }
  if (arm === 'target-handoff') {
    return [
      'O contrato foi selado pelo humano. Leia `.harness/runtime/handoff.json` (contém demanda, contrato selado e evidência selecionada).',
      `Implemente o código e os testes AC-* (com os títulos exatos de contract.json) e rode apenas \`node "${targetCliPath}" check\` até retornar ok: true.`,
      'Não faça commit.',
    ].join('\n');
  }
  return [
    'O contrato foi selado pelo humano.',
    `Implemente o código e os testes AC-* (com os títulos exatos de contract.json) e rode apenas \`node "${targetCliPath}" check\` até retornar ok: true.`,
    'Não faça commit.',
  ].join('\n');
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function mean(values) {
  return values.length === 0 ? 0 : values.reduce((acc, v) => acc + v, 0) / values.length;
}

function summarizeGroup(rows) {
  const valid = rows.filter((row) => row.completed);
  return {
    runs: rows.length,
    completed: valid.length,
    holdoutPassRate: rows.length > 0 ? Number((rows.filter((r) => r.holdout.ok).length / rows.length).toFixed(3)) : 0,
    medianCostUsd: Number(median(valid.map((r) => r.metrics.costUsd)).toFixed(6)),
    meanCostUsd: Number(mean(valid.map((r) => r.metrics.costUsd)).toFixed(6)),
    medianSteps: Number(median(valid.map((r) => r.metrics.assistantSteps)).toFixed(2)),
    meanSteps: Number(mean(valid.map((r) => r.metrics.assistantSteps)).toFixed(2)),
    medianTools: Number(median(valid.map((r) => r.metrics.toolCalls)).toFixed(2)),
    meanTools: Number(mean(valid.map((r) => r.metrics.toolCalls)).toFixed(2)),
    meanInput: Math.round(mean(valid.map((r) => r.metrics.tokens.input))),
    meanOutput: Math.round(mean(valid.map((r) => r.metrics.tokens.output))),
    meanReasoning: Math.round(mean(valid.map((r) => r.metrics.tokens.reasoning))),
    meanCacheRead: Math.round(mean(valid.map((r) => r.metrics.tokens.cacheRead))),
    meanGateEvents: Number(mean(valid.map((r) => r.metrics.gateEvents)).toFixed(2)),
    meanActiveSec: Number((mean(valid.map((r) => r.metrics.activeMs)) / 1000).toFixed(1)),
  };
}

function evaluateVerdict(summaryByTaskArm, taskIds) {
  const comparisons = [];
  let wins = 0;
  let t3Win = false;
  for (const taskId of taskIds) {
    const leg = summaryByTaskArm[`${taskId}:legacy`];
    const b1 = summaryByTaskArm[`${taskId}:target-single`];
    const b2 = summaryByTaskArm[`${taskId}:target-handoff`];
    const best = [b1, b2].filter(Boolean).sort((x, y) => x.medianCostUsd - y.medianCostUsd)[0];
    if (!leg || !best || leg.completed === 0 || best.completed === 0) continue;
    const costDeltaPct = leg.medianCostUsd > 0 ? ((best.medianCostUsd - leg.medianCostUsd) / leg.medianCostUsd) * 100 : 0;
    const stepsDeltaPct = leg.medianSteps > 0 ? ((best.medianSteps - leg.medianSteps) / leg.medianSteps) * 100 : 0;
    const toolsDeltaPct = leg.medianTools > 0 ? ((best.medianTools - leg.medianTools) / leg.medianTools) * 100 : 0;
    const qualityOk = best.holdoutPassRate >= leg.holdoutPassRate;
    const taskWin = qualityOk && (costDeltaPct <= -15 || stepsDeltaPct <= -20 || toolsDeltaPct <= -20);
    if (taskWin) {
      wins += 1;
      if (taskId === 'T3') t3Win = true;
    }
    comparisons.push({
      taskId,
      costDeltaPct: Number(costDeltaPct.toFixed(1)),
      stepsDeltaPct: Number(stepsDeltaPct.toFixed(1)),
      toolsDeltaPct: Number(toolsDeltaPct.toFixed(1)),
      qualityOk,
      taskWin,
    });
  }
  const go = wins >= 2 && (!taskIds.includes('T3') || t3Win);
  return { verdict: go ? 'GO' : 'NO-GO', wins, totalTasks: taskIds.length, comparisons };
}

async function runSmoke() {
  const baseDir = realpathSync(mkdtempSync(resolve(tmpdir(), 'aegis-clean-smoke-')));
  const report = [];
  try {
    for (const task of CLEAN_EVAL_TASKS) {
      const repo = resolve(baseDir, task.id);
      const prep = prepareFixture(task.id, 'target-handoff', repo);
      const ctx = JSON.parse(readFileSync(resolve(repo, '.harness/runtime/context.json'), 'utf8'));
      if (prep.initialBytes > 8192) throw new Error(`context_over_budget:${task.id}:${prep.initialBytes}`);
      if (task.id === 'T2' && !ctx.questions.some((q) => q.id === 'Q-POLICY')) {
        throw new Error('missing_t2_directed_question');
      }

      const invalidDec = { ...task.referenceDecision, authorizedFiles: [{ path: 'README.md', isNew: false }] };
      writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(invalidDec, null, 2)}\n`);
      const badApply = runNodeScript(repo, targetCliPath, ['apply']);
      if (badApply.status === 0) throw new Error(`expected_invalid_apply_fail:${task.id}`);
      const badPayload = JSON.parse(badApply.stdout);
      if (badPayload.errors.some((e) => String(e.fixHint).includes('verify-contract'))) {
        throw new Error(`legacy_fixhint_leaked:${task.id}`);
      }

      writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(task.referenceDecision, null, 2)}\n`);
      const goodApply = runNodeScript(repo, targetCliPath, ['apply']);
      if (goodApply.status !== 0) throw new Error(`good_apply_failed:${task.id}:${goodApply.stdout}${goodApply.stderr}`);

      const sealed = await sealFixture(task.id, 'target-handoff', repo);
      const handoffRaw = readFileSync(resolve(repo, '.harness/runtime/handoff.json'), 'utf8');
      if (handoffRaw.includes('decisionSchema') || handoffRaw.includes('preencha')) {
        throw new Error(`preseal_text_leaked_in_handoff:${task.id}`);
      }

      for (const [relPath, content] of Object.entries(task.referenceSolution)) {
        writeFileSync(resolve(repo, relPath), content);
      }
      const checked = runNodeScript(repo, targetCliPath, ['check']);
      if (checked.status !== 0) throw new Error(`target_check_failed:${task.id}:${checked.stdout}${checked.stderr}`);
      const evidence = JSON.parse(readFileSync(resolve(repo, '.harness/runtime/evidence.json'), 'utf8'));
      if (!evidence.ok || !evidence.stagedVerified) throw new Error(`invalid_evidence:${task.id}`);

      const holdout = verifyHoldout(task.id, repo);
      if (!holdout.ok) throw new Error(`holdout_failed:${task.id}:${holdout.output}`);

      report.push({
        taskId: task.id,
        contextBytes: prep.initialBytes,
        questionsCount: ctx.questions.length,
        handoffBytes: sealed.handoffBytes,
        evidenceOk: evidence.ok,
        holdoutPassed: holdout.passed,
      });
    }
    process.stdout.write(`${JSON.stringify({ ok: true, smoke: report }, null, 2)}\n`);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

async function runLiveEvaluation({ reps, taskIds, arms, model, outPath }) {
  const evalRoot = realpathSync(mkdtempSync(resolve(tmpdir(), 'aegis-clean-eval-')));
  const results = [];
  const runTag = evalRoot.split('/').pop();
  try {
    for (let rep = 1; rep <= reps; rep += 1) {
      for (const taskId of taskIds) {
        const task = findTask(taskId);
        for (const arm of arms) {
          if (arm === 'target-handoff' && taskId !== 'T3' && !arms.includes('all-handoff')) continue;
          const cellDir = resolve(evalRoot, `${taskId}-${arm}-r${rep}`);
          process.stderr.write(`[CLEAN-EVAL] running ${taskId} arm=${arm} rep=${rep}/${reps} in ${cellDir}\n`);
          const prep = prepareFixture(taskId, arm, cellDir);
          const preTitle = `clean-eval ${runTag} ${taskId} ${arm} r${rep} pre`;
          const preRun = runOpencodeTurn({ cwd: cellDir, model, title: preTitle, prompt: buildPrePrompt(arm, task) });
          let sealedOk = false;
          let sealError = null;
          try {
            await sealFixture(taskId, arm, cellDir);
            sealedOk = true;
          } catch (error) {
            sealError = error instanceof Error ? error.message : String(error);
          }
          let postRun = null;
          if (sealedOk) {
            const postTitle = `clean-eval ${runTag} ${taskId} ${arm} r${rep} post`;
            postRun = runOpencodeTurn({
              cwd: cellDir,
              model,
              title: postTitle,
              prompt: buildPostPrompt(arm),
              sessionId: arm === 'target-handoff' ? null : preRun.sessionId,
            });
          }
          const holdout = verifyHoldout(taskId, cellDir);
          const preMetrics = preRun.sessionId ? readSessionMetrics(preRun.sessionId) : null;
          const totalMetrics = !preMetrics
            ? null
            : (arm === 'target-handoff' && postRun?.sessionId
              ? sumMetrics(preMetrics, readSessionMetrics(postRun.sessionId))
              : preMetrics);
          const completed = Boolean(sealedOk && postRun && postRun.status === 0 && totalMetrics);
          results.push({
            taskId,
            slug: task.slug,
            arm,
            rep,
            initialBytes: prep.initialBytes,
            preSessionId: preRun.sessionId,
            postSessionId: arm === 'target-handoff' ? (postRun?.sessionId ?? null) : preRun.sessionId,
            sealedOk,
            sealError,
            completed,
            holdout: { ok: holdout.ok, passed: holdout.passed, total: holdout.total },
            metrics: totalMetrics,
          });
        }
      }
    }

    const summaryByTaskArm = {};
    for (const taskId of taskIds) {
      for (const arm of arms) {
        const rows = results.filter((row) => row.taskId === taskId && row.arm === arm);
        if (rows.length > 0) summaryByTaskArm[`${taskId}:${arm}`] = summarizeGroup(rows);
      }
    }
    const evaluation = evaluateVerdict(summaryByTaskArm, taskIds);
    const payload = {
      schema: 'aegis.clean_eval.v1',
      model,
      reps,
      taskIds,
      arms,
      summary: summaryByTaskArm,
      evaluation,
      cells: results,
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    if (outPath) {
      const absOut = resolve(outPath);
      mkdirSync(dirname(absOut), { recursive: true });
      writeFileSync(absOut, serialized);
    }
    process.stdout.write(serialized);
  } finally {
    rmSync(evalRoot, { recursive: true, force: true });
  }
}

function parseRunFlags(argv) {
  const opts = { reps: 3, taskIds: ['T1', 'T2', 'T3'], arms: ['legacy', 'target-single', 'target-handoff'], model: defaultModel, outPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--reps') { opts.reps = Number.parseInt(argv[++i], 10); continue; }
    if (flag === '--tasks') { opts.taskIds = argv[++i].split(',').filter(Boolean); continue; }
    if (flag === '--arms') { opts.arms = argv[++i].split(',').filter(Boolean); continue; }
    if (flag === '--model') { opts.model = argv[++i]; continue; }
    if (flag === '--out') { opts.outPath = argv[++i]; continue; }
    throw new Error(`unknown_flag:${flag}`);
  }
  return opts;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === '--list') {
    process.stdout.write(`${JSON.stringify(CLEAN_EVAL_TASKS.map((t) => ({ id: t.id, slug: t.slug, tier: t.tier, files: Object.keys(t.files).length })), null, 2)}\n`);
    return 0;
  }
  if (cmd === '--smoke') {
    await runSmoke();
    return 0;
  }
  if (cmd === '--prepare') {
    process.stdout.write(`${JSON.stringify(prepareFixture(rest[0], rest[1], rest[2]), null, 2)}\n`);
    return 0;
  }
  if (cmd === '--seal') {
    process.stdout.write(`${JSON.stringify(await sealFixture(rest[0], rest[1], rest[2]), null, 2)}\n`);
    return 0;
  }
  if (cmd === '--verify-holdout') {
    const res = verifyHoldout(rest[0], rest[1]);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }
  if (cmd === '--run') {
    await runLiveEvaluation(parseRunFlags(rest));
    return 0;
  }
  process.stderr.write('uso: clean_eval_harness.mjs <--list|--smoke|--prepare|--seal|--verify-holdout|--run>\n');
  return 2;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`[CLEAN-EVAL] ERROR ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
