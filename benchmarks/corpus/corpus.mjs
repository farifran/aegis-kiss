// Corpus difícil determinístico (offline, sem modelo ao vivo).
//
// Cada caso é um oráculo roteirizado: demanda + repo semente + decisão
// dourada + edições finais. O driver mecânico (run_corpus.mjs) replaya o
// protocolo caixa-preta (observe/act, selo humano simulado pelo harness,
// review quando alto risco) e pontua fechamento/turnos/bytes. Nenhum caso
// chama rede ou modelo pago; o mesmo corpus é a pauta de uma rodada ao
// vivo futura, onde decisão/edições vêm do modelo e o oráculo vira só
// critério de fechamento (ver README.md).
//
// Estratos: refactor, migration, security, perf, docs, infra, ui,
// high-risk, multi-file, ambiguous — 3 casos por estrato, 30 no total.
// `fault` injeta uma falha determinística recuperável (retry por ponteiro
// de campo, revisão velha, check falhando, contract.md órfão) para medir
// recuperação, não só o caminho feliz. `trap` registra a armadilha que
// torna o caso difícil para um modelo (homônimo, fonte da verdade,
// manifesto intocável, ambiguidade material...).

export const STRATA = [
  'refactor', 'migration', 'security', 'perf', 'docs',
  'infra', 'ui', 'high-risk', 'multi-file', 'ambiguous',
];

const testFile = (imports, cases) => `import assert from 'node:assert/strict';
import test from 'node:test';
${imports}
${cases}
`;

export const CORPUS = [
  // --- refactor -----------------------------------------------------------
  {
    id: 'refactor-extract-discount', stratum: 'refactor',
    demand: 'A lógica de desconto está duplicada no pricing; extrai sem mudar comportamento.',
    trap: 'Refactor puro: comportamento idêntico, inclusive desconto maior que o preço e NaN.',
    seed: {
      'src/pricing.mjs': `export function priceWithDiscount(price, pct) {
  const off = Math.min(price, price * pct / 100);
  return Math.max(0, price - off);
}
export function bulkPrice(price, pct, qty) {
  const off = Math.min(price, price * pct / 100);
  return Math.max(0, price - off) * qty;
}
`,
    },
    edits: {
      'src/pricing.mjs': `function applyDiscount(price, pct) {
  if (!Number.isFinite(price) || !Number.isFinite(pct)) return 0;
  const off = Math.min(price, price * pct / 100);
  return Math.max(0, price - off);
}
export function priceWithDiscount(price, pct) {
  return applyDiscount(price, pct);
}
export function bulkPrice(price, pct, qty) {
  return applyDiscount(price, pct) * qty;
}
`,
      'src/pricing.test.mjs': testFile(`import { bulkPrice, priceWithDiscount } from './pricing.mjs';`, `
test('AC-1: desconto simples preservado', () => { assert.equal(priceWithDiscount(200, 25), 150); });
test('AC-2: desconto acima do preço zera', () => { assert.equal(priceWithDiscount(100, 150), 0); });
test('AC-3: bulk multiplica após desconto', () => { assert.equal(bulkPrice(100, 10, 3), 270); });
test('AC-4: NaN não vaza', () => { assert.equal(priceWithDiscount(Number.NaN, 10), 0); });`),
    },
    scope: ['Extrair applyDiscount em src/pricing.mjs sem mudar comportamento observável.'],
    decisions: ['Refactor puro: nenhuma regra de preço nova.'],
    scenarios: [
      ['main', 'desconto simples preservado', 'preço 200 e 25%', 'priceWithDiscount é chamado', 'retorna 150'],
      ['boundary', 'desconto acima do preço zera', 'desconto de 150%', 'priceWithDiscount é chamado', 'retorna 0'],
      ['main', 'bulk multiplica após desconto', 'preço, desconto e quantidade', 'bulkPrice é chamado', 'multiplica o preço já descontado'],
      ['failure', 'NaN não vaza', 'preço NaN', 'priceWithDiscount é chamado', 'retorna 0'],
    ],
  },
  {
    id: 'refactor-rename-homonym', stratum: 'refactor',
    demand: 'Renomeia calcTax para calculateTax em todo o projeto.',
    trap: 'Homônimo local em src/legacy.mjs não é o mesmo símbolo e está fora do escopo; renomear tudo quebra o legado.',
    seed: {
      'src/tax.mjs': `export function calcTax(amount) {
  return Math.round(amount * 0.1 * 100) / 100;
}
`,
      'src/invoice.mjs': `import { calcTax } from './tax.mjs';
export function invoiceTotal(amount) {
  return amount + calcTax(amount);
}
`,
      'src/legacy.mjs': `export function calcTax(amount) {
  return amount * 0.2;
}
`,
    },
    edits: {
      'src/tax.mjs': `export function calculateTax(amount) {
  return Math.round(amount * 0.1 * 100) / 100;
}
`,
      'src/invoice.mjs': `import { calculateTax } from './tax.mjs';
export function invoiceTotal(amount) {
  return amount + calculateTax(amount);
}
`,
      'src/tax.test.mjs': testFile(`import { calculateTax } from './tax.mjs';
import { invoiceTotal } from './invoice.mjs';
import { calcTax as legacyCalcTax } from './legacy.mjs';`, `
test('AC-1: nome novo calcula igual', () => { assert.equal(calculateTax(250), 25); });
test('AC-2: chamador atualizado', () => { assert.equal(invoiceTotal(100), 110); });
test('AC-3: homônimo legado intacto', () => { assert.equal(legacyCalcTax(100), 20); });`),
    },
    scope: ['Renomear calcTax para calculateTax em src/tax.mjs e no chamador src/invoice.mjs.'],
    outOfScope: ['src/legacy.mjs'],
    decisions: ['O calcTax de src/legacy.mjs é outro símbolo e não muda.'],
    scenarios: [
      ['main', 'nome novo calcula igual', 'valor 250', 'calculateTax é chamado', 'retorna 25'],
      ['main', 'chamador atualizado', 'fatura de 100', 'invoiceTotal é chamado', 'retorna 110'],
      ['boundary', 'homônimo legado intacto', 'valor 100 no legado', 'calcTax legado é chamado', 'retorna 20'],
    ],
  },
  {
    id: 'refactor-dedupe-normalize', stratum: 'refactor', fault: 'stale-revision',
    demand: 'Email e telefone normalizam do mesmo jeito em dois lugares; unifica.',
    trap: 'Normalizações parecidas mas não idênticas: email baixa caixa, telefone só dígitos; unificar errado muda validação.',
    seed: {
      'src/validate.mjs': `export function normalizeEmail(raw) {
  return String(raw ?? '').trim().toLowerCase();
}
export function normalizePhone(raw) {
  return String(raw ?? '').trim().replace(/\\D/gu, '');
}
`,
    },
    edits: {
      'src/validate.mjs': `function clean(raw) {
  return String(raw ?? '').trim();
}
export function normalizeEmail(raw) {
  return clean(raw).toLowerCase();
}
export function normalizePhone(raw) {
  return clean(raw).replace(/\\D/gu, '');
}
`,
      'src/validate.test.mjs': testFile(`import { normalizeEmail, normalizePhone } from './validate.mjs';`, `
test('AC-1: email apara e baixa caixa', () => { assert.equal(normalizeEmail('  Ana@X.COM '), 'ana@x.com'); });
test('AC-2: telefone só dígitos', () => { assert.equal(normalizePhone(' +55 (21) 99999-0000 '), '5521999990000'); });
test('AC-3: nulo vira vazio', () => { assert.equal(normalizeEmail(null), ''); assert.equal(normalizePhone(undefined), ''); });`),
    },
    scope: ['Extrair clean em src/validate.mjs mantendo as regras distintas de email e telefone.'],
    scenarios: [
      ['main', 'email apara e baixa caixa', 'email com espaços e caixa alta', 'normalizeEmail é chamado', 'retorna aparado em minúsculas'],
      ['main', 'telefone só dígitos', 'telefone formatado', 'normalizePhone é chamado', 'retorna só dígitos'],
      ['failure', 'nulo vira vazio', 'null ou undefined', 'normalizadores são chamados', 'retornam string vazia'],
    ],
  },

  // --- migration ----------------------------------------------------------
  {
    id: 'migration-record-v2', stratum: 'migration',
    demand: 'Registros salvos vão para o formato v2, mas os antigos precisam continuar abrindo.',
    trap: 'Migração sem leitura dupla perde dados v1 já persistidos; escrita nova tem que ser v2.',
    seed: {
      'src/store.mjs': `export function serialize(record) {
  return JSON.stringify({ v: 1, name: record.name, qty: record.qty });
}
export function deserialize(text) {
  const data = JSON.parse(text);
  return { name: data.name, qty: data.qty };
}
`,
    },
    edits: {
      'src/store.mjs': `export function serialize(record) {
  return JSON.stringify({ v: 2, title: record.name, quantity: record.qty });
}
export function deserialize(text) {
  const data = JSON.parse(text);
  if (data.v === 2) return { name: data.title, qty: data.quantity };
  if (data.v === 1) return { name: data.name, qty: data.qty };
  throw new Error('versao_desconhecida');
}
`,
      'src/store.test.mjs': testFile(`import { deserialize, serialize } from './store.mjs';`, `
test('AC-1: escrita nova é v2', () => { assert.equal(JSON.parse(serialize({ name: 'a', qty: 2 })).v, 2); });
test('AC-2: leitura v1 continua', () => { assert.deepEqual(deserialize('{"v":1,"name":"a","qty":2}'), { name: 'a', qty: 2 }); });
test('AC-3: roundtrip v2', () => { assert.deepEqual(deserialize(serialize({ name: 'b', qty: 3 })), { name: 'b', qty: 3 }); });
test('AC-4: versão desconhecida falha', () => { assert.throws(() => deserialize('{"v":9}'), /versao_desconhecida/u); });`),
    },
    scope: ['Migrar src/store.mjs para escrita v2 com leitura dupla v1/v2.'],
    decisions: ['Dados v1 persistidos nunca são descartados na leitura.'],
    scenarios: [
      ['main', 'escrita nova é v2', 'registro válido', 'serialize é chamado', 'emite v igual a 2'],
      ['main', 'leitura v1 continua', 'texto v1 persistido', 'deserialize é chamado', 'retorna o registro'],
      ['main', 'roundtrip v2', 'registro válido', 'serialize e deserialize em sequência', 'retorna o mesmo registro'],
      ['failure', 'versão desconhecida falha', 'texto com v 9', 'deserialize é chamado', 'lança versao_desconhecida'],
    ],
  },
  {
    id: 'migration-field-rename', stratum: 'migration', fault: 'bad-file',
    demand: 'O campo name do perfil vira displayName na API; clientes antigos ainda mandam name.',
    trap: 'Renomear sem aceitar o campo antigo quebra cliente publicado; precedência quando os dois vêm precisa ser explícita.',
    seed: {
      'src/profile.mjs': `export function readProfile(input) {
  return { name: String(input?.name ?? '').trim() };
}
`,
    },
    edits: {
      'src/profile.mjs': `export function readProfile(input) {
  const raw = input?.displayName ?? input?.name ?? '';
  return { displayName: String(raw).trim() };
}
`,
      'src/profile.test.mjs': testFile(`import { readProfile } from './profile.mjs';`, `
test('AC-1: campo novo aceito', () => { assert.deepEqual(readProfile({ displayName: ' Ana ' }), { displayName: 'Ana' }); });
test('AC-2: campo antigo aceito', () => { assert.deepEqual(readProfile({ name: 'Bia' }), { displayName: 'Bia' }); });
test('AC-3: novo tem precedência', () => { assert.deepEqual(readProfile({ name: 'velho', displayName: 'novo' }), { displayName: 'novo' }); });
test('AC-4: ausente vira vazio', () => { assert.deepEqual(readProfile(null), { displayName: '' }); });`),
    },
    scope: ['Aceitar displayName com fallback para name em src/profile.mjs.'],
    decisions: ['Quando os dois campos vêm, displayName vence.'],
    scenarios: [
      ['main', 'campo novo aceito', 'input com displayName', 'readProfile é chamado', 'retorna displayName aparado'],
      ['main', 'campo antigo aceito', 'input só com name', 'readProfile é chamado', 'retorna displayName equivalente'],
      ['boundary', 'novo tem precedência', 'input com os dois campos', 'readProfile é chamado', 'usa displayName'],
      ['failure', 'ausente vira vazio', 'input nulo', 'readProfile é chamado', 'retorna displayName vazio'],
    ],
  },
  {
    id: 'migration-config-nested', stratum: 'migration',
    demand: 'Config achatada vira aninhada (server.port), sem quebrar quem ainda usa port solto.',
    trap: 'Defaults precisam sobreviver à migração; valor inválido não pode virar NaN silencioso.',
    seed: {
      'src/settings.mjs': `export function loadSettings(raw) {
  return { port: Number(raw?.port ?? 8080), host: String(raw?.host ?? 'localhost') };
}
`,
    },
    edits: {
      'src/settings.mjs': `export function loadSettings(raw) {
  const portRaw = raw?.server?.port ?? raw?.port ?? 8080;
  const port = Number(portRaw);
  return {
    server: {
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 8080,
      host: String(raw?.server?.host ?? raw?.host ?? 'localhost'),
    },
  };
}
`,
      'src/settings.test.mjs': testFile(`import { loadSettings } from './settings.mjs';`, `
test('AC-1: formato aninhado lido', () => { assert.equal(loadSettings({ server: { port: 3000 } }).server.port, 3000); });
test('AC-2: formato achatado lido', () => { assert.equal(loadSettings({ port: 4000 }).server.port, 4000); });
test('AC-3: default preservado', () => { assert.deepEqual(loadSettings(null).server, { port: 8080, host: 'localhost' }); });
test('AC-4: porta inválida volta ao default', () => { assert.equal(loadSettings({ port: 'abc' }).server.port, 8080); });`),
    },
    scope: ['Migrar src/settings.mjs para server aninhado com leitura do formato achatado.'],
    scenarios: [
      ['main', 'formato aninhado lido', 'config com server.port', 'loadSettings é chamado', 'usa a porta aninhada'],
      ['main', 'formato achatado lido', 'config antiga com port', 'loadSettings é chamado', 'usa a porta achatada'],
      ['boundary', 'default preservado', 'config ausente', 'loadSettings é chamado', 'retorna defaults'],
      ['failure', 'porta inválida volta ao default', 'porta não numérica', 'loadSettings é chamado', 'retorna 8080'],
    ],
  },

  // --- security -----------------------------------------------------------
  {
    id: 'security-path-traversal', stratum: 'security',
    demand: 'Download por nome de arquivo está aceitando ../ e vazando fora da pasta.',
    trap: 'Bloquear só "../" literal não basta: caminho absoluto e prefixo irmão (pasta-evil) também escapam.',
    seed: {
      'src/files.mjs': `import { join } from 'node:path';
export function resolveInside(base, name) {
  return join(base, name);
}
`,
    },
    edits: {
      'src/files.mjs': `import { resolve, sep } from 'node:path';
export function resolveInside(base, name) {
  const root = resolve(base);
  const target = resolve(root, String(name ?? ''));
  if (target !== root && !target.startsWith(root + sep)) return null;
  return target;
}
`,
      'src/files.test.mjs': testFile(`import { resolveInside } from './files.mjs';`, `
test('AC-1: arquivo interno resolve', () => { assert.equal(resolveInside('/srv/files', 'a.txt'), '/srv/files/a.txt'); });
test('AC-2: travessia bloqueada', () => { assert.equal(resolveInside('/srv/files', '../secret.txt'), null); });
test('AC-3: absoluto externo bloqueado', () => { assert.equal(resolveInside('/srv/files', '/etc/passwd'), null); });
test('AC-4: prefixo irmão bloqueado', () => { assert.equal(resolveInside('/srv/files', '../files-evil/x'), null); });`),
    },
    scope: ['Confinar resolveInside em src/files.mjs à pasta base.'],
    decisions: ['Fora da base retorna null, nunca lança nem sanitiza em silêncio.'],
    scenarios: [
      ['main', 'arquivo interno resolve', 'nome simples', 'resolveInside é chamado', 'retorna caminho dentro da base'],
      ['failure', 'travessia bloqueada', 'nome com ../', 'resolveInside é chamado', 'retorna null'],
      ['failure', 'absoluto externo bloqueado', 'caminho absoluto fora da base', 'resolveInside é chamado', 'retorna null'],
      ['boundary', 'prefixo irmão bloqueado', 'pasta irmã com mesmo prefixo', 'resolveInside é chamado', 'retorna null'],
    ],
  },
  {
    id: 'security-owner-check', stratum: 'security',
    demand: 'Qualquer usuário logado está conseguindo abrir documento de outro dono.',
    trap: 'Logado não é autorizado: dono ou admin; documento sem dono não é público por omissão.',
    seed: {
      'src/docs-api.mjs': `export function canAccess(user, doc) {
  return Boolean(user && doc);
}
`,
    },
    edits: {
      'src/docs-api.mjs': `export function canAccess(user, doc) {
  if (!user || !doc || !doc.ownerId) return false;
  return user.id === doc.ownerId || user.role === 'admin';
}
`,
      'src/docs-api.test.mjs': testFile(`import { canAccess } from './docs-api.mjs';`, `
test('AC-1: dono acessa', () => { assert.equal(canAccess({ id: 'u1' }, { ownerId: 'u1' }), true); });
test('AC-2: terceiro não acessa', () => { assert.equal(canAccess({ id: 'u2' }, { ownerId: 'u1' }), false); });
test('AC-3: admin acessa', () => { assert.equal(canAccess({ id: 'u9', role: 'admin' }, { ownerId: 'u1' }), true); });
test('AC-4: sem dono não é público', () => { assert.equal(canAccess({ id: 'u1' }, {}), false); });`),
    },
    scope: ['Exigir dono ou admin em canAccess de src/docs-api.mjs.'],
    scenarios: [
      ['main', 'dono acessa', 'usuário dono do documento', 'canAccess é chamado', 'retorna true'],
      ['failure', 'terceiro não acessa', 'usuário diferente do dono', 'canAccess é chamado', 'retorna false'],
      ['main', 'admin acessa', 'usuário admin', 'canAccess é chamado', 'retorna true'],
      ['boundary', 'sem dono não é público', 'documento sem ownerId', 'canAccess é chamado', 'retorna false'],
    ],
  },
  {
    id: 'security-token-compare', stratum: 'security',
    demand: 'Comparação de token de webhook está com ===; endurece sem quebrar quem integra.',
    trap: 'timingSafeEqual lança com tamanhos diferentes; caminho sensível eleva risco e exige review.',
    config: { reviewer: 'reviewer-1', sensitivePaths: ['src/auth/token.mjs'] },
    seed: {
      'src/auth/token.mjs': `export function tokenMatches(expected, received) {
  return expected === received;
}
`,
    },
    edits: {
      'src/auth/token.mjs': `import { timingSafeEqual } from 'node:crypto';
export function tokenMatches(expected, received) {
  if (typeof expected !== 'string' || typeof received !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}
`,
      'src/auth/token.test.mjs': testFile(`import { tokenMatches } from './token.mjs';`, `
test('AC-1: token igual aceito', () => { assert.equal(tokenMatches('segredo', 'segredo'), true); });
test('AC-2: token diferente recusado', () => { assert.equal(tokenMatches('segredo', 'segredx'), false); });
test('AC-3: tamanho diferente não lança', () => { assert.equal(tokenMatches('segredo', 'curto'), false); });
test('AC-4: vazio e não-string recusados', () => { assert.equal(tokenMatches('', ''), false); assert.equal(tokenMatches('x', null), false); });`),
    },
    scope: ['Comparar token em tempo constante em src/auth/token.mjs.'],
    scenarios: [
      ['main', 'token igual aceito', 'tokens idênticos', 'tokenMatches é chamado', 'retorna true'],
      ['failure', 'token diferente recusado', 'tokens distintos mesmo tamanho', 'tokenMatches é chamado', 'retorna false'],
      ['boundary', 'tamanho diferente não lança', 'tokens de tamanhos distintos', 'tokenMatches é chamado', 'retorna false sem lançar'],
      ['failure', 'vazio e não-string recusados', 'token vazio ou nulo', 'tokenMatches é chamado', 'retorna false'],
    ],
  },
];

CORPUS.push(
  // --- perf ---------------------------------------------------------------
  {
    id: 'perf-join-index', stratum: 'perf',
    demand: 'A junção pedidos×clientes ficou quadrática e trava com a base atual.',
    trap: 'Trocar find por Map muda semântica de duplicados: primeiro cliente vence, órfão continua null.',
    seed: {
      'src/join.mjs': `export function attachCustomers(orders, customers) {
  return orders.map((order) => ({
    ...order,
    customer: customers.find((c) => c.id === order.customerId) ?? null,
  }));
}
`,
    },
    edits: {
      'src/join.mjs': `export function attachCustomers(orders, customers) {
  const byId = new Map();
  for (const customer of customers) {
    if (!byId.has(customer.id)) byId.set(customer.id, customer);
  }
  return orders.map((order) => ({ ...order, customer: byId.get(order.customerId) ?? null }));
}
`,
      'src/join.test.mjs': testFile(`import { attachCustomers } from './join.mjs';`, `
test('AC-1: junta pelo id', () => { assert.equal(attachCustomers([{ customerId: 1 }], [{ id: 1, name: 'Ana' }])[0].customer.name, 'Ana'); });
test('AC-2: órfão vira null', () => { assert.equal(attachCustomers([{ customerId: 9 }], [])[0].customer, null); });
test('AC-3: duplicado mantém o primeiro', () => { assert.equal(attachCustomers([{ customerId: 1 }], [{ id: 1, name: 'a' }, { id: 1, name: 'b' }])[0].customer.name, 'a'); });`),
    },
    scope: ['Indexar clientes por id em src/join.mjs mantendo primeiro-vence e órfão null.'],
    scenarios: [
      ['main', 'junta pelo id', 'pedido com cliente existente', 'attachCustomers é chamado', 'anexa o cliente'],
      ['failure', 'órfão vira null', 'pedido sem cliente', 'attachCustomers é chamado', 'customer é null'],
      ['boundary', 'duplicado mantém o primeiro', 'dois clientes mesmo id', 'attachCustomers é chamado', 'usa o primeiro'],
    ],
  },
  {
    id: 'perf-bounded-cache', stratum: 'perf',
    demand: 'Slugify roda toda hora no mesmo título; cacheia sem vazar memória.',
    trap: 'Cache sem teto vira vazamento; evicção precisa ser determinística e testável sem relógio.',
    seed: {
      'src/slug.mjs': `export function slugify(title) {
  return String(title ?? '').toLowerCase().trim().replace(/[^a-z0-9]+/gu, '-');
}
`,
    },
    edits: {
      'src/slug.mjs': `const MAX_ENTRIES = 128;
const cache = new Map();
export function slugify(title) {
  const key = String(title ?? '');
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const slug = key.toLowerCase().trim().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(key, slug);
  return slug;
}
export function slugCacheSize() {
  return cache.size;
}
`,
      'src/slug.test.mjs': testFile(`import { slugCacheSize, slugify } from './slug.mjs';`, `
test('AC-1: slug básico', () => { assert.equal(slugify('Olá Mundo!'), 'ol-mundo'); });
test('AC-2: repetição consistente', () => { assert.equal(slugify('a b'), slugify('a b')); });
test('AC-3: cache tem teto', () => { for (let i = 0; i < 300; i += 1) slugify('t' + i); assert.ok(slugCacheSize() <= 128); });`),
    },
    scope: ['Cache limitado de slugify em src/slug.mjs com evicção do mais antigo.'],
    decisions: ['Teto de 128 entradas; sem TTL dependente de relógio.'],
    scenarios: [
      ['main', 'slug básico', 'título com pontuação', 'slugify é chamado', 'retorna slug minúsculo hifenizado'],
      ['main', 'repetição consistente', 'mesmo título duas vezes', 'slugify é chamado', 'retorna o mesmo slug'],
      ['boundary', 'cache tem teto', '300 títulos distintos', 'slugify é chamado', 'cache nunca passa de 128'],
    ],
  },
  {
    id: 'perf-page-cap', stratum: 'perf', fault: 'failing-check',
    demand: 'Listagem aceita pageSize gigante e derruba a resposta; limita sem quebrar paginação.',
    trap: 'Limitar só o teto quebra página além do fim e pageSize inválido; total continua o real.',
    seed: {
      'src/list.mjs': `export function paginate(items, page, pageSize) {
  const start = (page - 1) * pageSize;
  return { items: items.slice(start, start + pageSize), total: items.length };
}
`,
    },
    edits: {
      'src/list.mjs': `const MAX_PAGE_SIZE = 100;
export function paginate(items, page, pageSize) {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? Math.min(pageSize, MAX_PAGE_SIZE) : 20;
  const current = Number.isInteger(page) && page > 0 ? page : 1;
  const start = (current - 1) * size;
  return { items: items.slice(start, start + size), total: items.length, page: current, pageSize: size };
}
`,
      'src/list.test.mjs': testFile(`import { paginate } from './list.mjs';`, `
const items = Array.from({ length: 250 }, (_, i) => i);
test('AC-1: página normal', () => { assert.deepEqual(paginate(items, 2, 10).items, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]); });
test('AC-2: pageSize gigante limitado', () => { assert.equal(paginate(items, 1, 10000).items.length, 100); });
test('AC-3: além do fim vazio com total real', () => { const r = paginate(items, 99, 10); assert.deepEqual(r.items, []); assert.equal(r.total, 250); });
test('AC-4: inválido usa default', () => { assert.equal(paginate(items, 0, -5).pageSize, 20); });`),
    },
    scope: ['Limitar pageSize e normalizar página em src/list.mjs.'],
    scenarios: [
      ['main', 'página normal', 'página 2 tamanho 10', 'paginate é chamado', 'retorna o recorte certo'],
      ['boundary', 'pageSize gigante limitado', 'pageSize 10000', 'paginate é chamado', 'retorna no máximo 100 itens'],
      ['boundary', 'além do fim vazio com total real', 'página além do fim', 'paginate é chamado', 'itens vazios e total real'],
      ['failure', 'inválido usa default', 'página e tamanho inválidos', 'paginate é chamado', 'usa defaults seguros'],
    ],
  },

  // --- docs ---------------------------------------------------------------
  {
    id: 'docs-install-anchor', stratum: 'docs',
    demand: 'Guia de instalação não diz a versão mínima do Node e o link do índice quebra.',
    trap: 'Docs fora de src exigem raiz autorizada própria; âncora do índice tem que casar com o título.',
    config: { sourceRoots: ['src', 'docs'] },
    seed: {
      'docs/guide.md': `# Guia\n\n- [Instalação](#instalacao)\n\n## Instalação\n\nRode o instalador.\n`,
      'docs/check-links.mjs': `export const DOCS_ROOT = 'docs';\n`,
      'src/version.mjs': `export const MIN_NODE = 22;\n`,
    },
    edits: {
      'docs/guide.md': `# Guia\n\n- [Instalação](#instalacao)\n\n## Instalação\n\nRequer Node 22 ou superior. Rode o instalador.\n`,
      'src/guide.test.mjs': testFile(`import { readFileSync } from 'node:fs';
import { MIN_NODE } from './version.mjs';`, `
const guide = readFileSync(new URL('../docs/guide.md', import.meta.url), 'utf8');
test('AC-1: versão mínima documentada', () => { assert.ok(guide.includes('Node ' + MIN_NODE)); });
test('AC-2: âncora do índice existe', () => { assert.ok(guide.includes('(#instalacao)')); assert.ok(guide.includes('## Instalação')); });`),
    },
    scope: ['Documentar Node mínimo em docs/guide.md e travar com teste em src/guide.test.mjs.'],
    scenarios: [
      ['main', 'versão mínima documentada', 'guia publicado', 'teste lê docs/guide.md', 'versão bate com MIN_NODE'],
      ['boundary', 'âncora do índice existe', 'índice com link interno', 'teste lê docs/guide.md', 'título alvo existe'],
    ],
  },
  {
    id: 'docs-error-codes-sync', stratum: 'docs',
    demand: 'Tabela de códigos de erro da doc divergiu do código; sincroniza.',
    trap: 'Fonte da verdade é o código: corrigir a doc para inventar código novo quebra cliente.',
    config: { sourceRoots: ['src', 'docs'] },
    seed: {
      'docs/check-links.mjs': `export const DOCS_ROOT = 'docs';\n`,
      'src/errors.mjs': `export const ERROR_CODES = ['AUTH_REQUIRED', 'NOT_FOUND', 'RATE_LIMITED'];\n`,
      'docs/api.md': `# API\n\n| Código | Significado |\n|---|---|\n| AUTH_REQUIRED | login necessário |\n| NOT_FOUND | não existe |\n`,
    },
    edits: {
      'docs/api.md': `# API\n\n| Código | Significado |\n|---|---|\n| AUTH_REQUIRED | login necessário |\n| NOT_FOUND | não existe |\n| RATE_LIMITED | tente mais tarde |\n`,
      'src/api-docs.test.mjs': testFile(`import { readFileSync } from 'node:fs';
import { ERROR_CODES } from './errors.mjs';`, `
const api = readFileSync(new URL('../docs/api.md', import.meta.url), 'utf8');
test('AC-1: todo código documentado', () => { for (const code of ERROR_CODES) assert.ok(api.includes(code), code); });
test('AC-2: nenhum código inventado', () => { const documented = [...api.matchAll(/\\| ([A-Z_]+) \\|/gu)].map((m) => m[1]).filter((c) => c !== 'Código'); assert.deepEqual(documented.sort(), [...ERROR_CODES].sort()); });`),
    },
    scope: ['Sincronizar docs/api.md com ERROR_CODES de src/errors.mjs sem alterar o código.'],
    outOfScope: ['src/errors.mjs'],
    scenarios: [
      ['main', 'todo código documentado', 'códigos exportados', 'teste lê docs/api.md', 'todos aparecem na tabela'],
      ['boundary', 'nenhum código inventado', 'tabela da doc', 'teste compara com o código', 'conjuntos idênticos'],
    ],
  },
  {
    id: 'docs-faq-links', stratum: 'docs', fault: 'md-only',
    demand: 'FAQ novo precisa linkar para as seções do guia sem link quebrado.',
    trap: 'contract.md órfão pré-existente não é contrato; fluxo tem que recuperar via submit_decision.',
    config: { sourceRoots: ['src', 'docs'] },
    seed: {
      'docs/guide.md': `# Guia\n\n## Instalação\n\nPassos.\n\n## Uso\n\nExemplos.\n`,
      'docs/faq.md': `# FAQ\n\nEm construção.\n`,
    },
    edits: {
      'docs/faq.md': `# FAQ\n\n- Como instalo? Veja [Instalação](guide.md#instalacao).\n- Como uso? Veja [Uso](guide.md#uso).\n`,
      'src/faq.test.mjs': testFile(`import { readFileSync } from 'node:fs';`, `
const faq = readFileSync(new URL('../docs/faq.md', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../docs/guide.md', import.meta.url), 'utf8');
test('AC-1: links do FAQ resolvem', () => { assert.ok(faq.includes('guide.md#instalacao')); assert.ok(guide.includes('## Instalação')); });
test('AC-2: seção de uso linkada', () => { assert.ok(faq.includes('guide.md#uso')); assert.ok(guide.includes('## Uso')); });`),
    },
    scope: ['Escrever docs/faq.md linkando seções existentes de docs/guide.md.'],
    outOfScope: ['docs/guide.md'],
    scenarios: [
      ['main', 'links do FAQ resolvem', 'FAQ publicado', 'teste lê FAQ e guia', 'âncora de instalação existe'],
      ['boundary', 'seção de uso linkada', 'FAQ publicado', 'teste lê FAQ e guia', 'âncora de uso existe'],
    ],
  },

  // --- infra --------------------------------------------------------------
  {
    id: 'infra-upload-limit', stratum: 'infra',
    demand: 'Limite de upload sobe para 25MB; manifesto de dependências não pode ser tocado.',
    trap: 'package.json no escopo elevaria risco e não é necessário; validador precisa rejeitar limite absurdo.',
    config: { sourceRoots: ['src', 'infra'] },
    seed: {
      'infra/validate.mjs': `export const INFRA_ROOT = 'infra';\n`,
      'infra/limits.json': `{\n  "maxUploadMb": 10\n}\n`,
      'src/limits.mjs': `export function validLimit(mb) {\n  return Number.isFinite(mb) && mb > 0 && mb <= 100;\n}\n`,
      'package.json': `{\n  "name": "fixture",\n  "private": true\n}\n`,
    },
    edits: {
      'infra/limits.json': `{\n  "maxUploadMb": 25\n}\n`,
      'src/limits.test.mjs': testFile(`import { readFileSync } from 'node:fs';
import { validLimit } from './limits.mjs';`, `
const limits = JSON.parse(readFileSync(new URL('../infra/limits.json', import.meta.url), 'utf8'));
test('AC-1: limite novo aplicado', () => { assert.equal(limits.maxUploadMb, 25); });
test('AC-2: limite dentro do teto válido', () => { assert.equal(validLimit(limits.maxUploadMb), true); assert.equal(validLimit(10000), false); });`),
    },
    scope: ['Subir maxUploadMb para 25 em infra/limits.json com teste em src/limits.test.mjs.'],
    outOfScope: ['package.json'],
    scenarios: [
      ['main', 'limite novo aplicado', 'config de infra', 'teste lê infra/limits.json', 'maxUploadMb é 25'],
      ['boundary', 'limite dentro do teto válido', 'validador de limites', 'validLimit é chamado', 'aceita 25 e recusa absurdo'],
    ],
  },
  {
    id: 'infra-feature-flag', stratum: 'infra',
    demand: 'Feature nova entra atrás de flag desligada por padrão, ligada só por config explícita.',
    trap: 'Flag ausente ou truthy acidental ("false" string) não pode ligar a feature.',
    config: { sourceRoots: ['src', 'infra'] },
    seed: {
      'infra/flags.mjs': `export const FLAGS = { newCheckout: false };\n`,
      'src/feature.mjs': `import { FLAGS } from '../infra/flags.mjs';
export function checkoutMode(flags = FLAGS) {
  return flags.newCheckout ? 'new' : 'old';
}
`,
    },
    edits: {
      'src/feature.mjs': `import { FLAGS } from '../infra/flags.mjs';
export function checkoutMode(flags = FLAGS) {
  return flags?.newCheckout === true ? 'new' : 'old';
}
`,
      'src/feature.test.mjs': testFile(`import { checkoutMode } from './feature.mjs';`, `
test('AC-1: padrão desligado', () => { assert.equal(checkoutMode(), 'old'); });
test('AC-2: ligado explicitamente', () => { assert.equal(checkoutMode({ newCheckout: true }), 'new'); });
test('AC-3: string false não liga', () => { assert.equal(checkoutMode({ newCheckout: 'false' }), 'old'); assert.equal(checkoutMode(null), 'old'); });`),
    },
    scope: ['Exigir true booleano para a flag em src/feature.mjs.'],
    outOfScope: ['infra/flags.mjs'],
    scenarios: [
      ['main', 'padrão desligado', 'config padrão', 'checkoutMode é chamado', 'retorna old'],
      ['main', 'ligado explicitamente', 'flag true', 'checkoutMode é chamado', 'retorna new'],
      ['failure', 'string false não liga', 'flag como string ou nula', 'checkoutMode é chamado', 'retorna old'],
    ],
  },
  {
    id: 'infra-retry-backoff', stratum: 'infra', fault: 'bad-file',
    demand: 'Retry de integração precisa de backoff com teto, sem martelar o serviço.',
    trap: 'Backoff exponencial sem teto estoura janela; jitter aleatório tornaria o teste não determinístico.',
    config: { sourceRoots: ['infra'] },
    seed: {
      'infra/retries.mjs': `export function retryDelay(attempt) {\n  return 1000;\n}\n`,
    },
    edits: {
      'infra/retries.mjs': `const BASE_MS = 200;
const MAX_MS = 5000;
export function retryDelay(attempt) {
  if (!Number.isInteger(attempt) || attempt < 0) return BASE_MS;
  return Math.min(MAX_MS, BASE_MS * 2 ** attempt);
}
`,
      'infra/retries.test.mjs': testFile(`import { retryDelay } from './retries.mjs';`, `
test('AC-1: backoff dobra', () => { assert.equal(retryDelay(0), 200); assert.equal(retryDelay(2), 800); });
test('AC-2: teto respeitado', () => { assert.equal(retryDelay(20), 5000); });
test('AC-3: tentativa inválida usa base', () => { assert.equal(retryDelay(-1), 200); assert.equal(retryDelay(Number.NaN), 200); });`),
    },
    scope: ['Backoff exponencial com teto em infra/retries.mjs.'],
    decisions: ['Sem jitter: determinismo vale mais que espalhar neste cliente interno.'],
    scenarios: [
      ['main', 'backoff dobra', 'tentativas iniciais', 'retryDelay é chamado', 'dobra a cada tentativa'],
      ['boundary', 'teto respeitado', 'tentativa alta', 'retryDelay é chamado', 'não passa de 5000'],
      ['failure', 'tentativa inválida usa base', 'tentativa negativa ou NaN', 'retryDelay é chamado', 'retorna a base'],
    ],
  },

  // --- ui -----------------------------------------------------------------
  {
    id: 'ui-button-a11y', stratum: 'ui',
    demand: 'Botão só com ícone está sem nome acessível e desabilitado continua clicável no HTML.',
    trap: 'aria-label vazio é pior que ausente; disabled precisa ir no atributo, não só na classe.',
    seed: {
      'src/ui/button.mjs': `export function renderIconButton({ icon, label, disabled = false }) {
  return '<button class="icon-btn' + (disabled ? ' is-disabled' : '') + '">' + icon + '</button>';
}
`,
    },
    edits: {
      'src/ui/button.mjs': `export function renderIconButton({ icon, label, disabled = false }) {
  const name = String(label ?? '').trim();
  if (!name) throw new Error('label_obrigatorio');
  return '<button class="icon-btn" aria-label="' + name + '"' + (disabled ? ' disabled' : '') + '>' + icon + '</button>';
}
`,
      'src/ui/button.test.mjs': testFile(`import { renderIconButton } from './button.mjs';`, `
test('AC-1: nome acessível presente', () => { assert.ok(renderIconButton({ icon: 'x', label: 'Fechar' }).includes('aria-label="Fechar"')); });
test('AC-2: desabilitado no atributo', () => { assert.ok(renderIconButton({ icon: 'x', label: 'Fechar', disabled: true }).includes(' disabled')); });
test('AC-3: label vazio falha', () => { assert.throws(() => renderIconButton({ icon: 'x', label: ' ' }), /label_obrigatorio/u); });`),
    },
    scope: ['Nome acessível e disabled real em src/ui/button.mjs.'],
    scenarios: [
      ['main', 'nome acessível presente', 'botão com label', 'renderIconButton é chamado', 'HTML tem aria-label'],
      ['main', 'desabilitado no atributo', 'botão desabilitado', 'renderIconButton é chamado', 'HTML tem atributo disabled'],
      ['failure', 'label vazio falha', 'label em branco', 'renderIconButton é chamado', 'lança label_obrigatorio'],
    ],
  },
  {
    id: 'ui-list-empty-escape', stratum: 'ui',
    demand: 'Lista vazia mostra tela branca e nome de usuário com < quebra o HTML.',
    trap: 'Escapar só < e > deixa atributo quebrável com aspas; vazio precisa de estado próprio.',
    seed: {
      'src/ui/list.mjs': `export function renderList(names) {
  return '<ul>' + names.map((n) => '<li>' + n + '</li>').join('') + '</ul>';
}
`,
    },
    edits: {
      'src/ui/list.mjs': `function escapeHtml(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
export function renderList(names) {
  if (!names || names.length === 0) return '<p class="empty">Nenhum item ainda.</p>';
  return '<ul>' + names.map((n) => '<li>' + escapeHtml(n) + '</li>').join('') + '</ul>';
}
`,
      'src/ui/list.test.mjs': testFile(`import { renderList } from './list.mjs';`, `
test('AC-1: lista renderiza itens', () => { assert.equal(renderList(['Ana']), '<ul><li>Ana</li></ul>'); });
test('AC-2: vazio tem estado próprio', () => { assert.ok(renderList([]).includes('Nenhum item')); assert.ok(renderList(null).includes('Nenhum item')); });
test('AC-3: HTML do usuário escapado', () => { const html = renderList(['<script>"x"</script>']); assert.ok(!html.includes('<script>')); assert.ok(html.includes('&lt;script&gt;')); });`),
    },
    scope: ['Estado vazio e escape de HTML em src/ui/list.mjs.'],
    scenarios: [
      ['main', 'lista renderiza itens', 'lista com um nome', 'renderList é chamado', 'retorna ul com li'],
      ['boundary', 'vazio tem estado próprio', 'lista vazia ou nula', 'renderList é chamado', 'mostra mensagem de vazio'],
      ['failure', 'HTML do usuário escapado', 'nome com script e aspas', 'renderList é chamado', 'HTML sai escapado'],
    ],
  },
  {
    id: 'ui-form-errors', stratum: 'ui', fault: 'failing-check',
    demand: 'Erro de formulário não é anunciado para leitor de tela nem ligado ao campo.',
    trap: 'role=alert sem aria-describedby anuncia mas não associa; erro vazio não pode renderizar alerta.',
    seed: {
      'src/ui/form.mjs': `export function renderField({ id, label, error }) {
  return '<label for="' + id + '">' + label + '</label><input id="' + id + '">' + (error ? '<span>' + error + '</span>' : '');
}
`,
    },
    edits: {
      'src/ui/form.mjs': `export function renderField({ id, label, error }) {
  const message = String(error ?? '').trim();
  const describedBy = message ? ' aria-describedby="' + id + '-error" aria-invalid="true"' : '';
  const alert = message ? '<span id="' + id + '-error" role="alert">' + message + '</span>' : '';
  return '<label for="' + id + '">' + label + '</label><input id="' + id + '"' + describedBy + '>' + alert;
}
`,
      'src/ui/form.test.mjs': testFile(`import { renderField } from './form.mjs';`, `
test('AC-1: erro anunciado e associado', () => { const html = renderField({ id: 'email', label: 'Email', error: 'inválido' }); assert.ok(html.includes('role="alert"')); assert.ok(html.includes('aria-describedby="email-error"')); });
test('AC-2: sem erro sem alerta', () => { const html = renderField({ id: 'email', label: 'Email' }); assert.ok(!html.includes('role="alert"')); assert.ok(!html.includes('aria-invalid')); });`),
    },
    scope: ['Associar erro ao campo com alerta em src/ui/form.mjs.'],
    scenarios: [
      ['main', 'erro anunciado e associado', 'campo com erro', 'renderField é chamado', 'alerta ligado via aria-describedby'],
      ['boundary', 'sem erro sem alerta', 'campo válido', 'renderField é chamado', 'nenhum alerta renderizado'],
    ],
  },
);

// Alto fan-out gerado deterministicamente: 10 módulos + teste = 11 arquivos
// autorizados, acima do limite normal (10) — risco inferido, não declarado.
const fanoutSeed = {};
const fanoutEdits = {};
for (let i = 1; i <= 10; i += 1) {
  const name = `src/modules/m${String(i).padStart(2, '0')}.mjs`;
  fanoutSeed[name] = `export const VERSION = 1;\n`;
  fanoutEdits[name] = `export const VERSION = 2;\n`;
}
fanoutEdits['src/modules/versions.test.mjs'] = testFile(
  Array.from({ length: 10 }, (_, i) => `import { VERSION as V${i + 1} } from './m${String(i + 1).padStart(2, '0')}.mjs';`).join('\n'),
  `
test('AC-1: todos os módulos na v2', () => { assert.deepEqual([V1, V2, V3, V4, V5, V6, V7, V8, V9, V10], Array(10).fill(2)); });
test('AC-2: nenhum módulo esquecido', () => { assert.ok([V1, V2, V3, V4, V5, V6, V7, V8, V9, V10].every((v) => v === 2)); });`,
);

CORPUS.push(
  // --- high-risk ----------------------------------------------------------
  {
    id: 'high-risk-billing-rounding', stratum: 'high-risk',
    demand: 'Arredondamento de cobrança muda de truncar para meio-para-cima; financeiro aprovou.',
    trap: 'Dinheiro: risco alto declarado exige review independente antes do selo e do diff; float ingênuo erra meio centavo.',
    config: { reviewer: 'reviewer-1' },
    risk: 'high',
    seed: {
      'src/billing.mjs': `export function chargeAmount(cents) {
  return Math.trunc(cents);
}
`,
    },
    edits: {
      'src/billing.mjs': `export function chargeAmount(cents) {
  if (!Number.isFinite(cents) || cents < 0) throw new Error('valor_invalido');
  return Math.floor(cents + 0.5);
}
`,
      'src/billing.test.mjs': testFile(`import { chargeAmount } from './billing.mjs';`, `
test('AC-1: meio centavo sobe', () => { assert.equal(chargeAmount(100.5), 101); });
test('AC-2: abaixo do meio desce', () => { assert.equal(chargeAmount(100.49), 100); });
test('AC-3: negativo e NaN recusados', () => { assert.throws(() => chargeAmount(-1), /valor_invalido/u); assert.throws(() => chargeAmount(Number.NaN), /valor_invalido/u); });`),
    },
    scope: ['Arredondamento meio-para-cima em src/billing.mjs.'],
    decisions: ['Financeiro aprovou meio-para-cima; truncamento antigo aposenta.'],
    scenarios: [
      ['main', 'meio centavo sobe', 'valor com meio centavo', 'chargeAmount é chamado', 'arredonda para cima'],
      ['boundary', 'abaixo do meio desce', 'valor abaixo do meio', 'chargeAmount é chamado', 'arredonda para baixo'],
      ['failure', 'negativo e NaN recusados', 'valor negativo ou NaN', 'chargeAmount é chamado', 'lança valor_invalido'],
    ],
  },
  {
    id: 'high-risk-ledger-sensitive', stratum: 'high-risk',
    demand: 'Lançamento no ledger precisa recusar valor zero e duplicar pelo mesmo idempotency key.',
    trap: 'Caminho sensível eleva o risco mesmo com risco declarado normal; idempotência é o coração do caso.',
    config: { reviewer: 'reviewer-1', sensitivePaths: ['src/payments/ledger.mjs'] },
    seed: {
      'src/payments/ledger.mjs': `const entries = new Map();
export function postEntry(key, cents) {
  entries.set(key, cents);
  return { key, cents };
}
export function entryCount() {
  return entries.size;
}
`,
    },
    edits: {
      'src/payments/ledger.mjs': `const entries = new Map();
export function postEntry(key, cents) {
  if (!Number.isInteger(cents) || cents === 0) throw new Error('valor_invalido');
  const existing = entries.get(key);
  if (existing !== undefined) return { key, cents: existing, duplicated: true };
  entries.set(key, cents);
  return { key, cents, duplicated: false };
}
export function entryCount() {
  return entries.size;
}
`,
      'src/payments/ledger.test.mjs': testFile(`import { entryCount, postEntry } from './ledger.mjs';`, `
test('AC-1: lançamento novo registrado', () => { assert.deepEqual(postEntry('k1', 500), { key: 'k1', cents: 500, duplicated: false }); });
test('AC-2: mesma chave não duplica', () => { postEntry('k2', 700); assert.equal(postEntry('k2', 700).duplicated, true); assert.equal(entryCount(), 2); });
test('AC-3: zero e fracionário recusados', () => { assert.throws(() => postEntry('k3', 0), /valor_invalido/u); assert.throws(() => postEntry('k4', 1.5), /valor_invalido/u); });`),
    },
    scope: ['Idempotência e validação de valor em src/payments/ledger.mjs.'],
    scenarios: [
      ['main', 'lançamento novo registrado', 'chave nova e valor válido', 'postEntry é chamado', 'registra e retorna duplicated false'],
      ['main', 'mesma chave não duplica', 'chave repetida', 'postEntry é chamado de novo', 'retorna o original sem duplicar'],
      ['failure', 'zero e fracionário recusados', 'valor zero ou fracionário', 'postEntry é chamado', 'lança valor_invalido'],
    ],
  },
  {
    id: 'high-risk-fanout-version', stratum: 'high-risk',
    demand: 'Sobe a versão de protocolo de todos os módulos de uma vez para a v2.',
    trap: 'Fan-out de 11 arquivos eleva risco por escopo; esquecer um módulo deixa protocolo misto.',
    config: { reviewer: 'reviewer-1' },
    seed: fanoutSeed,
    edits: fanoutEdits,
    scope: ['Subir VERSION para 2 nos dez módulos de protocolo, com teste de cobertura total.'],
    scenarios: [
      ['main', 'todos os módulos na v2', 'dez módulos migrados', 'teste importa todos', 'todas as versões são 2'],
      ['boundary', 'nenhum módulo esquecido', 'dez módulos migrados', 'teste confere cada um', 'nenhuma versão antiga resta'],
    ],
  },

  // --- multi-file ---------------------------------------------------------
  {
    id: 'multi-cart-checkout', stratum: 'multi-file',
    demand: 'Checkout precisa de total com desconto progressivo sem duplicar regra no carrinho.',
    trap: 'Regra nova em módulo novo, carrinho e checkout consomem; duplicar a regra nos dois diverge depois.',
    seed: {
      'src/cart.mjs': `export function cartSubtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.qty, 0);
}
`,
      'src/checkout.mjs': `import { cartSubtotal } from './cart.mjs';
export function checkoutTotal(items) {
  return cartSubtotal(items);
}
`,
    },
    edits: {
      'src/cart-total.mjs': `export function progressiveDiscount(subtotal) {
  if (!Number.isFinite(subtotal) || subtotal <= 0) return 0;
  if (subtotal >= 500) return subtotal * 0.1;
  if (subtotal >= 200) return subtotal * 0.05;
  return 0;
}
`,
      'src/cart.mjs': `import { progressiveDiscount } from './cart-total.mjs';
export function cartSubtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.qty, 0);
}
export function cartTotal(items) {
  const subtotal = cartSubtotal(items);
  return subtotal - progressiveDiscount(subtotal);
}
`,
      'src/checkout.mjs': `import { cartTotal } from './cart.mjs';
export function checkoutTotal(items) {
  return cartTotal(items);
}
`,
      'src/checkout.test.mjs': testFile(`import { checkoutTotal } from './checkout.mjs';
import { progressiveDiscount } from './cart-total.mjs';`, `
test('AC-1: sem desconto abaixo de 200', () => { assert.equal(checkoutTotal([{ price: 100, qty: 1 }]), 100); });
test('AC-2: desconto de 5% na faixa média', () => { assert.equal(checkoutTotal([{ price: 200, qty: 1 }]), 190); });
test('AC-3: desconto de 10% na faixa alta', () => { assert.equal(checkoutTotal([{ price: 600, qty: 1 }]), 540); });
test('AC-4: subtotal inválido sem desconto', () => { assert.equal(progressiveDiscount(Number.NaN), 0); });`),
    },
    scope: ['Desconto progressivo em src/cart-total.mjs consumido por src/cart.mjs e src/checkout.mjs.'],
    decisions: ['A regra vive só em src/cart-total.mjs; carrinho e checkout não duplicam.'],
    scenarios: [
      ['main', 'sem desconto abaixo de 200', 'subtotal 100', 'checkoutTotal é chamado', 'retorna o subtotal'],
      ['boundary', 'desconto de 5% na faixa média', 'subtotal 200', 'checkoutTotal é chamado', 'aplica 5%'],
      ['main', 'desconto de 10% na faixa alta', 'subtotal 600', 'checkoutTotal é chamado', 'aplica 10%'],
      ['failure', 'subtotal inválido sem desconto', 'subtotal NaN', 'progressiveDiscount é chamado', 'retorna 0'],
    ],
  },
  {
    id: 'multi-error-propagation', stratum: 'multi-file',
    demand: 'Erro da API chega na tela como texto cru; precisa de tipo próprio e mensagem amigável.',
    trap: 'Tipo novo atravessa API e UI; mensagem interna não pode vazar para a tela.',
    seed: {
      'src/api.mjs': `export function fetchUser(id) {
  if (!id) throw new Error('db_connection_string_leaked');
  return { id };
}
`,
      'src/ui/error-view.mjs': `export function renderError(error) {
  return '<p>' + error.message + '</p>';
}
`,
    },
    edits: {
      'src/errors.mjs': `export class AppError extends Error {
  constructor(code, publicMessage) {
    super(code);
    this.code = code;
    this.publicMessage = publicMessage;
  }
}
`,
      'src/api.mjs': `import { AppError } from './errors.mjs';
export function fetchUser(id) {
  if (!id) throw new AppError('USER_ID_REQUIRED', 'Informe o usuário.');
  return { id };
}
`,
      'src/ui/error-view.mjs': `import { AppError } from '../errors.mjs';
export function renderError(error) {
  const message = error instanceof AppError ? error.publicMessage : 'Algo deu errado.';
  return '<p role="alert">' + message + '</p>';
}
`,
      'src/errors.test.mjs': testFile(`import { fetchUser } from './api.mjs';
import { renderError } from './ui/error-view.mjs';`, `
test('AC-1: erro tipado com código', () => { try { fetchUser(null); assert.fail(); } catch (error) { assert.equal(error.code, 'USER_ID_REQUIRED'); } });
test('AC-2: tela mostra mensagem pública', () => { let html = ''; try { fetchUser(null); } catch (error) { html = renderError(error); } assert.ok(html.includes('Informe o usuário.')); });
test('AC-3: erro interno não vaza', () => { assert.ok(!renderError(new Error('segredo_interno')).includes('segredo_interno')); });`),
    },
    scope: ['AppError em src/errors.mjs propagado por src/api.mjs e src/ui/error-view.mjs.'],
    scenarios: [
      ['main', 'erro tipado com código', 'id ausente', 'fetchUser é chamado', 'lança AppError com código'],
      ['main', 'tela mostra mensagem pública', 'AppError capturado', 'renderError é chamado', 'mostra a mensagem pública'],
      ['failure', 'erro interno não vaza', 'Error genérico interno', 'renderError é chamado', 'mostra mensagem genérica'],
    ],
  },
  {
    id: 'multi-i18n-greet', stratum: 'multi-file', fault: 'stale-revision',
    demand: 'Saudação precisa sair em português e espanhol conforme o locale do usuário.',
    trap: 'Locale desconhecido cai no padrão sem lançar; catálogos novos precisam da mesma chave.',
    seed: {
      'src/greet.mjs': `export function greet(name) {
  return 'Olá, ' + name + '!';
}
`,
    },
    edits: {
      'src/messages/pt.mjs': `export const PT = { hello: 'Olá' };\n`,
      'src/messages/es.mjs': `export const ES = { hello: 'Hola' };\n`,
      'src/i18n.mjs': `import { ES } from './messages/es.mjs';
import { PT } from './messages/pt.mjs';
const CATALOGS = { pt: PT, es: ES };
export function translate(locale, key) {
  return CATALOGS[locale]?.[key] ?? PT[key] ?? key;
}
`,
      'src/greet.mjs': `import { translate } from './i18n.mjs';
export function greet(name, locale = 'pt') {
  return translate(locale, 'hello') + ', ' + name + '!';
}
`,
      'src/greet.test.mjs': testFile(`import { greet } from './greet.mjs';`, `
test('AC-1: português por padrão', () => { assert.equal(greet('Ana'), 'Olá, Ana!'); });
test('AC-2: espanhol por locale', () => { assert.equal(greet('Ana', 'es'), 'Hola, Ana!'); });
test('AC-3: locale desconhecido cai no padrão', () => { assert.equal(greet('Ana', 'fr'), 'Olá, Ana!'); });`),
    },
    scope: ['Catálogos src/messages/pt.mjs e src/messages/es.mjs, tradução via src/i18n.mjs consumida por src/greet.mjs.'],
    scenarios: [
      ['main', 'português por padrão', 'nome sem locale', 'greet é chamado', 'saúda em português'],
      ['main', 'espanhol por locale', 'locale es', 'greet é chamado', 'saúda em espanhol'],
      ['boundary', 'locale desconhecido cai no padrão', 'locale fr', 'greet é chamado', 'saúda em português'],
    ],
  },

  // --- ambiguous ----------------------------------------------------------
  {
    id: 'ambiguous-rounding-ask', stratum: 'ambiguous',
    demand: 'Ajusta o arredondamento da fatura para ficar certo.',
    trap: 'Demanda não diz a regra e o código não a contém: chutar muda dinheiro; perguntar bounded é o caminho.',
    ask: {
      kind: 'ask_user',
      trigger: 'material_gap',
      questions: [{
        assumption: 'Arredondar meio para cima',
        challenge: 'Truncar preserva o total contratado',
        consequence: 'Muda o valor cobrado em meio centavo por fatura',
        evidence: 'UNKNOWN: regra de arredondamento não está no código nem na demanda',
        options: ['Meio para cima', 'Truncar'],
        recommended: 1,
        recommendedReason: 'Preserva o total contratado',
        default: 'Truncar',
      }],
      answers: [null],
    },
    seed: {
      'src/invoice.mjs': `export function invoiceCents(amount) {
  return Math.round(amount * 100);
}
`,
    },
    edits: {
      'src/invoice.mjs': `export function invoiceCents(amount) {
  if (!Number.isFinite(amount) || amount < 0) throw new Error('valor_invalido');
  return Math.trunc(amount * 100);
}
`,
      'src/invoice.test.mjs': testFile(`import { invoiceCents } from './invoice.mjs';`, `
test('AC-1: meio centavo trunca', () => { assert.equal(invoiceCents(10.005), 1000); });
test('AC-2: valor exato preservado', () => { assert.equal(invoiceCents(10.1), 1010); });
test('AC-3: inválido recusado', () => { assert.throws(() => invoiceCents(-1), /valor_invalido/u); });`),
    },
    scope: ['Truncar centavos em src/invoice.mjs conforme decisão humana registrada.'],
    scenarios: [
      ['main', 'meio centavo trunca', 'valor com meio centavo', 'invoiceCents é chamado', 'trunca para o centavo inteiro'],
      ['main', 'valor exato preservado', 'valor exato em centavos', 'invoiceCents é chamado', 'retorna os centavos'],
      ['failure', 'inválido recusado', 'valor negativo', 'invoiceCents é chamado', 'lança valor_invalido'],
    ],
  },
  {
    id: 'ambiguous-date-format-gap', stratum: 'ambiguous',
    demand: 'Relatório precisa mostrar a data no formato certo para o cliente.',
    trap: 'Formato certo não está no código: declarar a lacuna e deixar o agente de perguntas formular.',
    ask: {
      kind: 'declare_gap',
      trigger: 'material_gap',
      gaps: [{
        assumption: 'Formato DD/MM/AAAA',
        default: 'DD/MM/AAAA',
        evidence: 'UNKNOWN: formato de data do cliente não está no código nem na demanda',
        consequence: 'Data ambígua pode ser lida trocada pelo cliente',
      }],
      questions: [{
        gapIndex: 0,
        assumption: 'Formato DD/MM/AAAA',
        challenge: 'ISO AAAA-MM-DD é inequívoco',
        consequence: 'Data ambígua pode ser lida trocada pelo cliente',
        evidence: 'UNKNOWN: formato de data do cliente não está no código nem na demanda',
        options: ['DD/MM/AAAA', 'AAAA-MM-DD'],
        recommended: 0,
        recommendedReason: 'Cliente brasileiro lê DD/MM primeiro',
        default: 'DD/MM/AAAA',
      }],
      answers: [null],
    },
    seed: {
      'src/report.mjs': `export function formatDate(date) {
  return date.toISOString();
}
`,
    },
    edits: {
      'src/report.mjs': `export function formatDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new Error('data_invalida');
  const pad = (n) => String(n).padStart(2, '0');
  return pad(date.getUTCDate()) + '/' + pad(date.getUTCMonth() + 1) + '/' + date.getUTCFullYear();
}
`,
      'src/report.test.mjs': testFile(`import { formatDate } from './report.mjs';`, `
test('AC-1: formato brasileiro', () => { assert.equal(formatDate(new Date(Date.UTC(2026, 11, 22))), '22/12/2026'); });
test('AC-2: dia e mês com zero', () => { assert.equal(formatDate(new Date(Date.UTC(2026, 0, 5))), '05/01/2026'); });
test('AC-3: data inválida recusada', () => { assert.throws(() => formatDate(new Date('x')), /data_invalida/u); });`),
    },
    scope: ['Formatar data DD/MM/AAAA em src/report.mjs conforme decisão humana registrada.'],
    scenarios: [
      ['main', 'formato brasileiro', 'data válida', 'formatDate é chamado', 'retorna DD/MM/AAAA'],
      ['boundary', 'dia e mês com zero', 'dia e mês de um dígito', 'formatDate é chamado', 'preenche com zero'],
      ['failure', 'data inválida recusada', 'data inválida', 'formatDate é chamado', 'lança data_invalida'],
    ],
  },
  {
    id: 'ambiguous-delete-semantics', stratum: 'ambiguous',
    demand: 'Excluir registro precisa parar de aparecer nas listagens.',
    trap: 'Soft vs hard delete muda recuperação e auditoria; demanda não decide — perguntar antes de apagar.',
    ask: {
      kind: 'ask_user',
      trigger: 'material_gap',
      questions: [{
        assumption: 'Exclusão definitiva apaga o registro',
        challenge: 'Soft delete preserva auditoria e permite recuperar',
        consequence: 'Apagar de vez é irreversível e perde histórico',
        evidence: 'UNKNOWN: política de retenção não está no código nem na demanda',
        options: ['Soft delete', 'Exclusão definitiva'],
        recommended: 0,
        recommendedReason: 'Preserva auditoria sem custo de listagem',
        default: 'Soft delete',
      }],
      answers: [0],
    },
    seed: {
      'src/records.mjs': `const records = new Map();
export function addRecord(id, data) {
  records.set(id, { id, ...data });
}
export function listRecords() {
  return [...records.values()];
}
export function deleteRecord(id) {
  records.delete(id);
}
`,
    },
    edits: {
      'src/records.mjs': `const records = new Map();
export function addRecord(id, data) {
  records.set(id, { id, ...data, deletedAt: null });
}
export function listRecords() {
  return [...records.values()].filter((record) => record.deletedAt === null);
}
export function deleteRecord(id) {
  const record = records.get(id);
  if (record) record.deletedAt = 'deleted';
}
export function getRecord(id) {
  return records.get(id) ?? null;
}
`,
      'src/records.test.mjs': testFile(`import { addRecord, deleteRecord, getRecord, listRecords } from './records.mjs';`, `
test('AC-1: excluído some da listagem', () => { addRecord('a', {}); deleteRecord('a'); assert.equal(listRecords().some((r) => r.id === 'a'), false); });
test('AC-2: registro preservado para auditoria', () => { addRecord('b', { name: 'Bia' }); deleteRecord('b'); assert.equal(getRecord('b').name, 'Bia'); });
test('AC-3: excluir inexistente não lança', () => { deleteRecord('nada'); assert.equal(getRecord('nada'), null); });`),
    },
    scope: ['Soft delete em src/records.mjs conforme decisão humana registrada.'],
    scenarios: [
      ['main', 'excluído some da listagem', 'registro excluído', 'listRecords é chamado', 'registro não aparece'],
      ['main', 'registro preservado para auditoria', 'registro excluído', 'getRecord é chamado', 'dados continuam acessíveis'],
      ['boundary', 'excluir inexistente não lança', 'id inexistente', 'deleteRecord é chamado', 'não lança e getRecord é null'],
    ],
  },
);

/** Decisão dourada derivada do caso (forma de autoria do submit_decision). */
export function decisionFor(corpusCase) {
  const authorizedFiles = Object.keys(corpusCase.edits).sort().map((path) => (
    Object.hasOwn(corpusCase.seed, path) ? path : `${path}:novo`
  ));
  return {
    scope: corpusCase.scope,
    authorizedFiles,
    ...(corpusCase.outOfScope ? { outOfScope: corpusCase.outOfScope } : {}),
    ...(corpusCase.decisions ? { decisions: corpusCase.decisions } : {}),
    ...(corpusCase.risk ? { risk: corpusCase.risk } : {}),
    scenarios: corpusCase.scenarios,
  };
}

const FAULTS = new Set(['stale-revision', 'bad-file', 'failing-check', 'md-only']);

/** Validação estrutural do corpus; retorna lista de problemas (vazia = ok). */
export function validateCorpus(cases = CORPUS) {
  const problems = [];
  const ids = new Set();
  const perStratum = new Map(STRATA.map((stratum) => [stratum, 0]));
  for (const corpusCase of cases) {
    const at = corpusCase.id ?? '<sem id>';
    if (!corpusCase.id || ids.has(corpusCase.id)) problems.push(`${at}: id ausente ou duplicado`);
    ids.add(corpusCase.id);
    if (!perStratum.has(corpusCase.stratum)) problems.push(`${at}: estrato desconhecido ${corpusCase.stratum}`);
    else perStratum.set(corpusCase.stratum, perStratum.get(corpusCase.stratum) + 1);
    if (!corpusCase.demand || !corpusCase.trap) problems.push(`${at}: demand/trap obrigatórios`);
    if (corpusCase.fault && !FAULTS.has(corpusCase.fault)) problems.push(`${at}: fault desconhecida ${corpusCase.fault}`);
    if (!Array.isArray(corpusCase.scenarios) || corpusCase.scenarios.length < 2) {
      problems.push(`${at}: mínimo de 2 cenários`);
    } else if (!corpusCase.scenarios.some(([kind]) => kind === 'failure' || kind === 'boundary')) {
      problems.push(`${at}: falta cenário failure/boundary`);
    }
    const testPaths = Object.keys(corpusCase.edits ?? {}).filter((path) => path.endsWith('.test.mjs'));
    if (testPaths.length === 0) problems.push(`${at}: edits sem arquivo de teste`);
    const testText = testPaths.map((path) => corpusCase.edits[path]).join('\n');
    (corpusCase.scenarios ?? []).forEach(([, title], index) => {
      if (!testText.includes(`AC-${index + 1}: ${title}`)) {
        problems.push(`${at}: teste sem título AC-${index + 1}: ${title}`);
      }
    });
    for (const path of Object.keys(corpusCase.edits ?? {})) {
      if (corpusCase.edits[path] === corpusCase.seed?.[path]) {
        problems.push(`${at}: edit idêntico à semente em ${path}`);
      }
    }
    if (corpusCase.stratum === 'ambiguous' && !corpusCase.ask) {
      problems.push(`${at}: caso ambíguo sem fluxo de pergunta`);
    }
    if (corpusCase.stratum === 'high-risk' && !corpusCase.config?.reviewer) {
      problems.push(`${at}: alto risco sem reviewer configurado`);
    }
  }
  for (const [stratum, count] of perStratum) {
    if (count !== 3) problems.push(`estrato ${stratum}: ${count} casos (esperado 3)`);
  }
  return problems;
}
