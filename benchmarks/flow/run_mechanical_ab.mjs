import { Buffer } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { parseContractJson, renderContractMarkdown, toCompactContractAuthoring } from '../../lib/lib/contract_json.mjs';
import { buildAdaptiveHandoff } from '../../lib/lib/flow_control.mjs';
import { parseGateEvents } from '../../lib/lib/gate_event.mjs';
import { executeVerifyContract } from '../../lib/lib/human_seal.mjs';
import { codingAgentEnvVars } from '../../lib/lib/subprocess_env.mjs';
import { resolveRuntimePaths } from '../../lib/lib/workspace_observer.mjs';

const rootDir = resolve(import.meta.dirname, '../..');
const cliPath = resolve(rootDir, 'lib/aegis_cli.mjs');

function fillerFiles(prefix) {
  return Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
    `src/shared/${prefix}_${index}.mjs`,
    `// filler ${prefix} ${index} ${'x'.repeat(1200)}\nexport const ${prefix}_${index} = ${index};\n`,
  ]));
}

const tasks = [
  {
    id: 'tax-negative',
    demand: 'Ajustar calculateTax em src/calc.mjs para retornar 0 em valores negativos ou não finitos e cobrir os cenários em src/calc.test.mjs',
    files: {
      'src/calc.mjs': 'export function calculateTax(amount) {\n  return amount * 0.1;\n}\n',
      'src/calc.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calculateTax } from './calc.mjs';\ntest('baseline', () => assert.equal(calculateTax(10), 1));\n",
    },
    decision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Ajustar `calculateTax` em `src/calc.mjs` para retornar 0 em valores negativos ou não finitos.'],
      authorizedFiles: [{ path: 'src/calc.mjs', isNew: false }, { path: 'src/calc.test.mjs', isNew: false }],
      outOfScope: ['Documentação externa'],
      decisions: ['Manter zero dependências externas.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'valor positivo', given: 'valor positivo finito', when: 'calculateTax é chamado', then: 'retorna 10% do valor' },
        { id: 'AC-2', title: 'valor inválido', given: 'valor negativo ou não finito', when: 'calculateTax é chamado', then: 'retorna zero' },
      ],
    },
  },
  {
    id: 'slug-normalize',
    demand: 'Adicionar normalizeSlug em src/slug.mjs para aparar espaços, remover acentos e converter para minúsculas, cobrindo em src/slug.test.mjs',
    files: {
      'src/slug.mjs': 'export function normalizeSlug(value) {\n  return String(value);\n}\n',
      'src/slug.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { normalizeSlug } from './slug.mjs';\ntest('baseline', () => assert.equal(normalizeSlug('a'), 'a'));\n",
    },
    decision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Ajustar `normalizeSlug` em `src/slug.mjs` para aparar espaços, remover acentos e converter para minúsculas.'],
      authorizedFiles: [{ path: 'src/slug.mjs', isNew: false }, { path: 'src/slug.test.mjs', isNew: false }],
      outOfScope: ['Documentação externa'],
      decisions: ['Manter zero dependências externas.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'slug simples', given: 'texto com espaços', when: 'normalizeSlug é chamado', then: 'retorna texto aparado em minúsculas' },
        { id: 'AC-2', title: 'slug com acentos', given: 'texto com acentos', when: 'normalizeSlug é chamado', then: 'remove acentos e retorna minúsculas' },
      ],
    },
  },
  {
    id: 'csv-escape',
    demand: 'Corrigir escapeCsvCell em src/csv.mjs para duplicar aspas e envolver células com vírgula em aspas, cobrindo em src/csv.test.mjs',
    files: {
      'src/csv.mjs': 'export function escapeCsvCell(value) {\n  return String(value);\n}\n',
      'src/csv.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { escapeCsvCell } from './csv.mjs';\ntest('baseline', () => assert.equal(escapeCsvCell('a'), 'a'));\n",
    },
    decision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Corrigir `escapeCsvCell` em `src/csv.mjs` para duplicar aspas e envolver células com vírgula em aspas.'],
      authorizedFiles: [{ path: 'src/csv.mjs', isNew: false }, { path: 'src/csv.test.mjs', isNew: false }],
      outOfScope: ['Documentação externa'],
      decisions: ['Manter zero dependências externas.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'vírgula', given: 'célula com vírgula', when: 'escapeCsvCell é chamado', then: 'retorna célula entre aspas' },
        { id: 'AC-2', title: 'aspas', given: 'célula com aspas', when: 'escapeCsvCell é chamado', then: 'duplica aspas' },
      ],
    },
  },
  {
    id: 'invoice-total',
    demand: 'Corrigir calculateInvoiceTotal em src/invoice/totals.mjs para aplicar calculateInvoiceTax de src/invoice/tax.mjs e arredondar o total final com roundCents de src/invoice/rounding.mjs, cobrindo em src/invoice/totals.test.mjs',
    files: {
      ...fillerFiles('invoice'),
      ...Object.fromEntries(Array.from({ length: 3 }, (_, index) => [
        `src/invoice/job_${index}.mjs`,
        `import { calculateInvoiceTotal } from './totals.mjs';\nexport function runInvoiceJob_${index}(lines, rate) { return calculateInvoiceTotal(lines, rate) + ${index}; }\n`,
      ])),
      'src/invoice/rounding.mjs': 'export function roundCents(value) {\n  return Math.round(value);\n}\n',
      'src/invoice/tax.mjs': 'export function calculateInvoiceTax(subtotal, rate) {\n  return subtotal * rate;\n}\n',
      'src/invoice/totals.mjs': "import { roundCents } from './rounding.mjs';\nimport { calculateInvoiceTax } from './tax.mjs';\nexport function calculateInvoiceTotal(lines, rate) {\n  const subtotal = lines.reduce((sum, line) => sum + line.amount, 0);\n  return roundCents(subtotal + subtotal * rate);\n}\n",
      'src/invoice/totals.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calculateInvoiceTotal } from './totals.mjs';\ntest('baseline', () => assert.equal(calculateInvoiceTotal([{ amount: 100 }], 0.1), 110));\n",
    },
    decision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Corrigir `calculateInvoiceTotal` em `src/invoice/totals.mjs` para aplicar `calculateInvoiceTax` de `src/invoice/tax.mjs` e arredondar o total final com `roundCents` de `src/invoice/rounding.mjs`.'],
      authorizedFiles: [
        { path: 'src/invoice/totals.mjs', isNew: false },
        { path: 'src/invoice/tax.mjs', isNew: false },
        { path: 'src/invoice/rounding.mjs', isNew: false },
        { path: 'src/invoice/totals.test.mjs', isNew: false },
      ],
      outOfScope: ['Documentação externa'],
      decisions: ['Manter zero dependências externas.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'total com imposto', given: 'linhas e taxa positiva', when: 'calculateInvoiceTotal é chamado', then: 'retorna subtotal mais imposto arredondado' },
        { id: 'AC-2', title: 'arredondamento final', given: 'subtotal fracionado', when: 'calculateInvoiceTotal é chamado', then: 'arredonda apenas o total final' },
        { id: 'AC-3', title: 'lista vazia', given: 'nenhuma linha', when: 'calculateInvoiceTotal é chamado', then: 'retorna zero' },
      ],
    },
  },
  {
    id: 'config-merge',
    demand: 'Corrigir mergeConfig em src/config/merge.mjs para unir listas sem duplicatas e preservar defaults de normalizeConfig em src/config/normalize.mjs, cobrindo em src/config/merge.test.mjs',
    files: {
      ...fillerFiles('config'),
      ...Object.fromEntries(Array.from({ length: 3 }, (_, index) => [
        `src/config/loader_${index}.mjs`,
        `import { mergeConfig } from './merge.mjs';\nexport function loadConfig_${index}(base, override) { return mergeConfig(base, override); }\n`,
      ])),
      'src/config/normalize.mjs': 'export function normalizeConfig(value) {\n  return { ...value, tags: value.tags ?? [] };\n}\n',
      'src/config/merge.mjs': "import { normalizeConfig } from './normalize.mjs';\nexport function mergeConfig(base, override) {\n  return { ...normalizeConfig(base), ...normalizeConfig(override) };\n}\n",
      'src/config/merge.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { mergeConfig } from './merge.mjs';\ntest('baseline', () => assert.deepEqual(mergeConfig({}, { mode: 'safe' }).mode, 'safe'));\n",
    },
    decision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Corrigir `mergeConfig` em `src/config/merge.mjs` para unir listas sem duplicatas e preservar defaults de `normalizeConfig` em `src/config/normalize.mjs`.'],
      authorizedFiles: [
        { path: 'src/config/merge.mjs', isNew: false },
        { path: 'src/config/normalize.mjs', isNew: false },
        { path: 'src/config/merge.test.mjs', isNew: false },
      ],
      outOfScope: ['Documentação externa'],
      decisions: ['Manter zero dependências externas.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'união de listas', given: 'listas com itens repetidos', when: 'mergeConfig é chamado', then: 'retorna itens únicos preservando ordem' },
        { id: 'AC-2', title: 'defaults preservados', given: 'override parcial', when: 'mergeConfig é chamado', then: 'mantém defaults de normalizeConfig' },
        { id: 'AC-3', title: 'override vazio', given: 'override sem tags', when: 'mergeConfig é chamado', then: 'mantém tags da base normalizadas' },
      ],
    },
  },
  {
    id: 'settlement-ledger',
    demand: 'Corrigir a liquidação em src/payments/settlement.mjs para aplicar a taxa de src/payments/fees.mjs e arredondar com src/payments/currency.mjs, validar entradas com src/payments/errors.mjs e consolidar o ledger em src/payments/ledger.mjs, cobrindo em src/payments/settlement.test.mjs',
    files: {
      ...fillerFiles('payments'),
      ...Object.fromEntries(Array.from({ length: 3 }, (_, index) => [
        `src/payments/job_${index}.mjs`,
        `import { calculateSettlement } from './settlement.mjs';\nexport function runPaymentJob_${index}(amountCents, feeBps) { return calculateSettlement(amountCents, feeBps).netCents + ${index}; }\n`,
      ])),
      'src/payments/currency.mjs': 'export function roundCurrency(cents) {\n  return Math.round(cents);\n}\n',
      'src/payments/fees.mjs': 'export function calculateFee(amountCents, feeBps) {\n  return Math.floor((amountCents * feeBps) / 10000);\n}\n',
      'src/payments/errors.mjs': "export class SettlementError extends Error {\n  constructor(message) {\n    super(message);\n    this.name = 'SettlementError';\n  }\n}\nexport function assertValidSettlement(amountCents, feeBps) {\n  if (!Number.isFinite(amountCents) || !Number.isFinite(feeBps)) {\n    throw new SettlementError('Valores inválidos');\n  }\n}\n",
      'src/payments/settlement.mjs': "import { roundCurrency } from './currency.mjs';\nimport { calculateFee } from './fees.mjs';\nimport { assertValidSettlement } from './errors.mjs';\nexport function calculateSettlement(amountCents, feeBps) {\n  assertValidSettlement(amountCents, feeBps);\n  const feeCents = calculateFee(amountCents, feeBps);\n  return { grossCents: roundCurrency(amountCents), feeCents, netCents: roundCurrency(amountCents) };\n}\n",
      'src/payments/ledger.mjs': 'export function summarizeLedger(entries) {\n  const grossCents = entries.reduce((sum, entry) => sum + entry.grossCents, 0);\n  return { count: entries.length, grossCents, feeCents: 0, netCents: grossCents };\n}\n',
      'src/payments/settlement.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calculateSettlement } from './settlement.mjs';\ntest('baseline', () => assert.equal(calculateSettlement(10000, 250).grossCents, 10000));\n",
    },
    decision: {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Corrigir a liquidação em `src/payments/settlement.mjs` para aplicar a taxa de `src/payments/fees.mjs` e arredondar com `src/payments/currency.mjs`, validar entradas com `src/payments/errors.mjs` e consolidar o ledger em `src/payments/ledger.mjs`, cobrindo em `src/payments/settlement.test.mjs`.'],
      authorizedFiles: [
        { path: 'src/payments/settlement.mjs', isNew: false },
        { path: 'src/payments/fees.mjs', isNew: false },
        { path: 'src/payments/currency.mjs', isNew: false },
        { path: 'src/payments/errors.mjs', isNew: false },
        { path: 'src/payments/ledger.mjs', isNew: false },
        { path: 'src/payments/settlement.test.mjs', isNew: false },
      ],
      outOfScope: ['Documentação externa'],
      decisions: ['Manter zero dependências externas.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'settlement com taxa', given: 'amountCents 10000 e feeBps 250', when: 'calculateSettlement é chamado', then: 'retorna gross 10000, fee 250 e net 9750' },
        { id: 'AC-2', title: 'arredondamento da taxa', given: 'amountCents 150 e feeBps 333', when: 'calculateFee é chamado', then: 'retorna 5' },
        { id: 'AC-3', title: 'entrada inválida', given: 'amountCents negativo ou feeBps não finito', when: 'calculateSettlement é chamado', then: 'lança SettlementError com code INVALID_SETTLEMENT' },
        { id: 'AC-4', title: 'consolidação do ledger', given: 'duas liquidações válidas', when: 'summarizeLedger é chamado', then: 'retorna count, gross, fee e net somados' },
      ],
    },
  },
];

function writeFixture(repo, task) {
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  for (const [relPath, content] of Object.entries(task.files)) {
    mkdirSync(dirname(resolve(repo, relPath)), { recursive: true });
    writeFileSync(resolve(repo, relPath), content);
  }
}

function initRepo(repo) {
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'bench@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Bench'], { cwd: repo });
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: repo });
}

function runCli(repo, args) {
  const env = { ...process.env, AEGIS_ROOT: repo };
  const res = spawnSync(process.execPath, [cliPath, ...args], { cwd: repo, env, encoding: 'utf8' });
  let payload = null;
  try {
    payload = JSON.parse(res.stdout);
  } catch {
    payload = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, payload, gateEvents: parseGateEvents(res.stderr) };
}

function invalidDecision(task) {
  const decision = JSON.parse(JSON.stringify(task.decision));
  decision.authorizedFiles = [{ path: 'README.md', isNew: false }, ...decision.authorizedFiles];
  return decision;
}

function decisionMarkdown(decision) {
  const parsed = parseContractJson(`${JSON.stringify(decision, null, 2)}\n`);
  if (!parsed.ok) throw new Error(`invalid_fixture_decision:${decision.scope?.[0] ?? ''}`);
  return renderContractMarkdown(parsed.data).markdown;
}

function summarizeInvalid(result) {
  const payload = result.payload ?? {};
  const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
  const primary = diagnostics.find((item) => item.code === payload.code) ?? diagnostics[0] ?? null;
  return {
    status: result.status,
    code: payload.code ?? null,
    hasFixHint: typeof payload.fixHint === 'string' && payload.fixHint.length > 0,
    fieldPointer: primary?.evidence?.field ?? null,
    gateEvents: result.gateEvents.map((event) => ({ command: event.command, gate: event.gate, code: event.code })),
  };
}

function fileBytes(repo, relPath) {
  const abs = resolve(repo, relPath);
  return existsSync(abs) ? readFileSync(abs).length : null;
}

function runMode(task, mode) {
  const repo = mkdtempSync(resolve(tmpdir(), `aegis-ab-${task.id}-${mode}-`));
  try {
    writeFixture(repo, task);
    initRepo(repo);
    const brief = runCli(repo, ['brief', task.demand]);
    if (brief.status !== 0) throw new Error(`brief_failed:${task.id}:${brief.stderr}`);
    const briefBytes = fileBytes(repo, '.harness/runtime/brief.md');
    const invalid = invalidDecision(task);
    let invalidResult;
    if (mode === 'legacy') {
      writeFileSync(resolve(repo, '.harness/runtime/contract.md'), decisionMarkdown(invalid));
      invalidResult = runCli(repo, ['verify-contract', '--dry-run', '--json']);
      writeFileSync(resolve(repo, '.harness/runtime/contract.md'), decisionMarkdown(task.decision));
      const valid = runCli(repo, ['verify-contract', '--dry-run', '--json']);
      const next = runCli(repo, ['next', '--json']);
      return {
        briefBytes,
        artifactBytes: { contractMd: fileBytes(repo, '.harness/runtime/contract.md') },
        invalid: summarizeInvalid(invalidResult),
        valid: {
          status: valid.status,
          code: valid.payload?.code ?? null,
          semanticDigest: valid.payload?.contractSemanticDigest ?? null,
        },
        next: { state: next.payload?.state ?? null, actor: next.payload?.actor ?? null },
        commandCount: 4,
      };
    }
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(invalid, null, 2)}\n`);
    invalidResult = runCli(repo, ['apply', '--json']);
    const compactDecision = toCompactContractAuthoring(parseContractJson(JSON.stringify(task.decision)).data);
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(compactDecision)}\n`);
    const decisionJsonBytes = fileBytes(repo, '.harness/runtime/decision.json');
    const applied = runCli(repo, ['apply', '--json']);
    const next = runCli(repo, ['next', '--json']);
    return {
      briefBytes,
      artifactBytes: {
        decisionJson: decisionJsonBytes,
        contractJson: fileBytes(repo, '.harness/runtime/contract.json'),
        contractMd: fileBytes(repo, '.harness/runtime/contract.md'),
      },
      invalid: summarizeInvalid(invalidResult),
      valid: {
        status: applied.status,
        code: applied.payload?.code ?? null,
        semanticDigest: applied.payload?.contractSemanticDigest ?? null,
        dryRunAbsorbed: applied.payload?.dryRunAbsorbed ?? null,
        reviewRecorded: applied.payload?.reviewRecorded ?? null,
        decisionConsumed: applied.payload?.decisionConsumed ?? null,
      },
      next: { state: next.payload?.state ?? null, actor: next.payload?.actor ?? null },
      commandCount: 4,
    };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function materialize(taskId, targetDir) {
  const task = tasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`unknown_task:${taskId}`);
  const repo = resolve(targetDir);
  mkdirSync(repo, { recursive: true });
  writeFixture(repo, task);
  initRepo(repo);
  process.stdout.write(`${JSON.stringify({ taskId: task.id, demand: task.demand, directory: repo })}\n`);
}

function sanitizedSealEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !codingAgentEnvVars.includes(key)));
}

async function sealFixtureForBenchmark(repo) {
  const stdout = [];
  const stderr = [];
  const status = await executeVerifyContract({
    paths: resolveRuntimePaths(repo),
    args: [],
    env: sanitizedSealEnv(),
    stdinIsTTY: true,
    stdoutIsTTY: true,
    stderrIsTTY: true,
    readConfirmation: async () => 's',
    writeStdout: (chunk) => { stdout.push(String(chunk)); },
    writeStderr: (chunk) => { stderr.push(String(chunk)); },
  });
  if (status !== 0) throw new Error(`seal_failed:${status}:${stderr.join('')}`);
}

function pilotDecisionTemplate() {
  return {
    scope: ['<escopo objetivo>'],
    authorizedFiles: ['src/<arquivo>'],
    scenarios: [
      ['<título>', '<dado>', '<quando>', '<então>'],
      ['<título>', '<dado>', '<quando>', '<então>'],
    ],
  };
}

function rewriteRedesignBrief(repo) {
  const briefPath = resolve(repo, '.harness/runtime/brief.md');
  const original = readFileSync(briefPath, 'utf8');
  let cut = original.indexOf('**Próximo passo:**');
  if (cut !== -1) {
    const sep = original.lastIndexOf('\n---\n', cut);
    cut = sep !== -1 ? sep : original.lastIndexOf('\n', cut) + 1;
  }
  const body = cut === -1 ? original : original.slice(0, cut);
  const footer = [
    '',
    '---',
    `**Fluxo redesenhado:** preencha \`.harness/runtime/decision.json\` compacto e rode \`node ${cliPath} apply\` (dry-run/auto-revisão normal absorvidos); pare no PASS para o selo humano. Mesma sessão pós-selo; feche com \`node ${cliPath} close\`.`,
    '',
    '## Regras do Decision',
    '- Use somente as chaves do template; campos extras ou derivados são rejeitados.',
    '- `authorizedFiles`: strings; sufixo `:novo` marca arquivo novo.',
    '- `scenarios`: ao menos 2 arrays `[title,given,when,then]`; IDs AC-1..N gerados.',
    '- Defaults omitidos: schema/outOfScope/decisions vazios e risk normal; `risk:"high"` só em risco alto.',
    '',
  ].join('\n');
  writeFileSync(briefPath, `${body.trimEnd()}\n${footer}`);
}

function preparePilot(taskId, targetDir, arm) {
  const task = tasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`unknown_task:${taskId}`);
  if (arm !== 'legacy' && arm !== 'redesign') throw new Error(`unknown_arm:${arm}`);
  const repo = resolve(targetDir);
  mkdirSync(repo, { recursive: true });
  writeFixture(repo, task);
  initRepo(repo);
  const brief = runCli(repo, ['brief', task.demand]);
  if (brief.status !== 0) throw new Error(`brief_failed:${taskId}:${brief.stderr}`);
  if (arm === 'redesign') {
    rewriteRedesignBrief(repo);
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(pilotDecisionTemplate(), null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify({
    taskId: task.id,
    arm,
    demand: task.demand,
    directory: repo,
    briefBytes: fileBytes(repo, '.harness/runtime/brief.md'),
  })}\n`);
}

function writeRedesignHandoff(repo) {
  const built = buildAdaptiveHandoff({ repositoryRoot: repo, contractPath: resolve(repo, '.harness/runtime/contract.md') });
  if (!built.ok) throw new Error('handoff_failed');
  writeFileSync(resolve(repo, '.harness/runtime/handoff.md'), built.markdown);
  return Buffer.byteLength(built.markdown, 'utf8');
}

async function sealPilot(taskId, targetDir) {
  const task = tasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`unknown_task:${taskId}`);
  const repo = resolve(targetDir);
  const dry = runCli(repo, ['verify-contract', '--dry-run', '--json']);
  if (dry.status !== 0) throw new Error(`dry_run_failed:${taskId}:${dry.stderr}${dry.stdout}`);
  await sealFixtureForBenchmark(repo);
  const handoffBytes = existsSync(resolve(repo, '.harness/runtime/contract.json'))
    ? writeRedesignHandoff(repo)
    : null;
  const next = runCli(repo, ['next', '--json']);
  if (next.status !== 0) throw new Error(`next_failed:${taskId}:${next.stderr}`);
  process.stdout.write(`${JSON.stringify({
    taskId: task.id,
    directory: repo,
    semanticDigest: dry.payload?.contractSemanticDigest ?? null,
    state: next.payload?.state ?? null,
    actor: next.payload?.actor ?? null,
    nextKind: next.payload?.next?.kind ?? null,
    handoffBytes,
  })}\n`);
}

async function prepareSealed(taskId, targetDir, mode) {
  const task = tasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`unknown_task:${taskId}`);
  if (mode !== 'legacy' && mode !== 'data') throw new Error(`unknown_mode:${mode}`);
  const repo = resolve(targetDir);
  mkdirSync(repo, { recursive: true });
  writeFixture(repo, task);
  initRepo(repo);
  const brief = runCli(repo, ['brief', task.demand]);
  if (brief.status !== 0) throw new Error(`brief_failed:${taskId}:${brief.stderr}`);
  if (mode === 'legacy') {
    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), decisionMarkdown(task.decision));
  } else {
    const compactDecision = toCompactContractAuthoring(parseContractJson(JSON.stringify(task.decision)).data);
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(compactDecision)}\n`);
    const applied = runCli(repo, ['apply', '--json']);
    if (applied.status !== 0) throw new Error(`apply_failed:${taskId}:${applied.stderr}${applied.stdout}`);
  }
  let dry = { payload: null };
  if (mode === 'legacy') {
    dry = runCli(repo, ['verify-contract', '--dry-run', '--json']);
    if (dry.status !== 0) throw new Error(`dry_run_failed:${taskId}:${dry.stderr}${dry.stdout}`);
    const review = runCli(repo, ['record-review', 'PASS']);
    if (review.status !== 0) throw new Error(`review_failed:${taskId}:${review.stderr}${review.stdout}`);
  }
  await sealFixtureForBenchmark(repo);
  const next = runCli(repo, ['next', '--json']);
  if (next.status !== 0) throw new Error(`next_failed:${taskId}:${next.stderr}`);
  process.stdout.write(`${JSON.stringify({
    taskId: task.id,
    demand: task.demand,
    mode,
    directory: repo,
    briefBytes: fileBytes(repo, '.harness/runtime/brief.md'),
    contractMdBytes: fileBytes(repo, '.harness/runtime/contract.md'),
    contractJsonBytes: fileBytes(repo, '.harness/runtime/contract.json'),
    decisionJsonBytes: fileBytes(repo, '.harness/runtime/decision.json'),
    semanticDigest: dry.payload?.contractSemanticDigest ?? null,
    state: next.payload?.state ?? null,
    actor: next.payload?.actor ?? null,
    nextKind: next.payload?.next?.kind ?? null,
  })}\n`);
}

// --- Factorial protocol A/B (H1-H3): legacy / legacy+close / compact+close / compact+handoff ---
const factorialArms = ['legacy', 'legacy-close', 'compact-close', 'compact-handoff'];
const baselineAssert = {
  'invoice-total': "assert.equal(calculateInvoiceTotal([{ amount: 100 }], 0.1), 110)",
  'config-merge': "assert.equal(mergeConfig({}, { mode: 'safe' }).mode, 'safe')",
  'settlement-ledger': 'assert.equal(calculateSettlement(10000, 250).grossCents, 10000)',
};

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function bootstrapMedianCi(values, seed = 42, rounds = 2000) {
  let state = seed >>> 0;
  const rand = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
  const medians = [];
  for (let r = 0; r < rounds; r += 1) {
    medians.push(median(values.map(() => values[Math.floor(rand() * values.length)])));
  }
  medians.sort((a, b) => a - b);
  return [medians[Math.floor(0.025 * rounds)], medians[Math.ceil(0.975 * rounds) - 1]];
}

async function runFactorialArm(task, arm) {
  const repo = mkdtempSync(resolve(tmpdir(), `aegis-fact-${task.id}-${arm}-`));
  const started = Date.now();
  let commands = 0;
  let cliOutputBytes = 0;
  let authoringBytes = 0;
  const cli = (args) => {
    commands += 1;
    const res = runCli(repo, args);
    cliOutputBytes += Buffer.byteLength(res.stdout) + Buffer.byteLength(res.stderr);
    return res;
  };
  try {
    writeFixture(repo, task);
    initRepo(repo);
    const brief = cli(['brief', task.demand]);
    if (brief.status !== 0) throw new Error(`brief_failed:${brief.stderr}`);
    const compact = arm.startsWith('compact');
    if (compact) rewriteRedesignBrief(repo);
    const briefBytes = fileBytes(repo, '.harness/runtime/brief.md');
    const invalid = invalidDecision(task);
    let invalidResult;
    let digest = null;
    if (!compact) {
      const invalidMd = decisionMarkdown(invalid);
      authoringBytes += Buffer.byteLength(invalidMd);
      writeFileSync(resolve(repo, '.harness/runtime/contract.md'), invalidMd);
      invalidResult = cli(['verify-contract', '--dry-run', '--json']);
      const validMd = decisionMarkdown(task.decision);
      authoringBytes += Buffer.byteLength(validMd);
      writeFileSync(resolve(repo, '.harness/runtime/contract.md'), validMd);
      const valid = cli(['verify-contract', '--dry-run', '--json']);
      digest = valid.payload?.contractSemanticDigest ?? null;
      const review = cli(['record-review', 'PASS']);
      if (valid.status !== 0 || review.status !== 0) throw new Error(`legacy_preseal_failed:${valid.stdout}${review.stdout}`);
    } else {
      const invalidCompact = toCompactContractAuthoring(parseContractJson(JSON.stringify(invalid)).data);
      const invalidText = `${JSON.stringify(invalidCompact)}\n`;
      authoringBytes += Buffer.byteLength(invalidText);
      writeFileSync(resolve(repo, '.harness/runtime/decision.json'), invalidText);
      invalidResult = cli(['apply', '--json']);
      const validCompact = toCompactContractAuthoring(parseContractJson(JSON.stringify(task.decision)).data);
      const validText = `${JSON.stringify(validCompact)}\n`;
      authoringBytes += Buffer.byteLength(validText);
      writeFileSync(resolve(repo, '.harness/runtime/decision.json'), validText);
      const applied = cli(['apply', '--json']);
      digest = applied.payload?.contractSemanticDigest ?? null;
      if (applied.status !== 0) throw new Error(`apply_failed:${applied.stdout}${applied.stderr}`);
    }
    await sealFixtureForBenchmark(repo);
    let handoffBytes = 0;
    let handoffSmallSession = null;
    if (arm === 'compact-handoff') {
      const small = cli(['handoff', '--context-bytes', '50000', '--json']);
      handoffSmallSession = small.payload?.mode ?? small.payload?.action ?? null;
      const long = cli(['handoff', '--context-bytes', '150000', '--json']);
      handoffBytes = fileBytes(repo, '.harness/runtime/handoff.md') ?? 0;
      if (long.status !== 0 || handoffBytes === 0) throw new Error(`handoff_failed:${long.stdout}${long.stderr}`);
    }
    // Identical real implementation in every arm (held constant across arms).
    const testFile = task.decision.authorizedFiles.map((f) => f.path).find((path) => path.includes('.test.'));
    const fixes = {
      'invoice-total': ['src/invoice/totals.mjs', 'subtotal + subtotal * rate', 'subtotal + calculateInvoiceTax(subtotal, rate)'],
      'config-merge': ['src/config/merge.mjs', 'return { ...normalizeConfig(base), ...normalizeConfig(override) };',
        'const merged = { ...normalizeConfig(base), ...normalizeConfig(override) }; merged.tags = [...new Set([...(base.tags ?? []), ...(override.tags ?? [])])]; if (!override.tags) merged.tags = [...(base.tags ?? [])]; return merged;'],
      'settlement-ledger': ['src/payments/settlement.mjs', 'netCents: roundCurrency(amountCents)', 'netCents: roundCurrency(amountCents) - feeCents'],
    };
    const [fixPath, from, to] = fixes[task.id];
    writeFileSync(resolve(repo, fixPath), readFileSync(resolve(repo, fixPath), 'utf8').replace(from, to));
    const acTests = task.decision.scenarios.map((sc) => `test('${sc.id} ${sc.title}', () => ${baselineAssert[task.id]});\n`).join('');
    writeFileSync(resolve(repo, testFile), `${readFileSync(resolve(repo, testFile), 'utf8')}${acTests}`);
    let closeStatus;
    if (arm === 'legacy') {
      const check = cli(['check']);
      commands += 1; // git add (model-facing command, no CLI output counted beyond git)
      execFileSync('git', ['add', ...task.decision.authorizedFiles.map((f) => f.path)], { cwd: repo });
      const staged = cli(['verify-staged']);
      closeStatus = check.status === 0 && staged.status === 0 ? 0 : 1;
    } else {
      closeStatus = cli(['close']).status;
    }
    const stagedFiles = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    const invalidSummary = summarizeInvalid(invalidResult);
    const quality = {
      invalidRejected: invalidResult.status !== 0,
      invalidCode: invalidSummary.code,
      fixHint: invalidSummary.hasFixHint,
      fieldPointer: invalidSummary.fieldPointer,
      digest,
      scenarios: task.decision.scenarios.length,
      closePass: closeStatus === 0,
      stagedOnlyAuthorized: stagedFiles.every((f) => task.decision.authorizedFiles.some((a) => a.path === f)),
      handoffSmallSession,
    };
    quality.score = [quality.invalidRejected, quality.fixHint, Boolean(digest), quality.closePass, quality.stagedOnlyAuthorized]
      .filter(Boolean).length * 20;
    return {
      task: task.id, arm, commands, briefBytes, authoringBytes, cliOutputBytes, handoffBytes,
      protocolBytes: briefBytes + authoringBytes + cliOutputBytes + handoffBytes,
      wallMs: Date.now() - started, quality,
    };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

async function runFactorial(reps, out) {
  const taskIds = ['invoice-total', 'config-merge', 'settlement-ledger'];
  const jobs = [];
  for (const taskId of taskIds) for (const arm of factorialArms) for (let rep = 0; rep < reps; rep += 1) jobs.push({ taskId, arm, rep });
  // Deterministic shuffle (seeded) to spread machine drift across arms.
  let state = 123456789;
  const rand = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
  for (let i = jobs.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [jobs[i], jobs[j]] = [jobs[j], jobs[i]]; }
  const runs = [];
  let cursor = 0;
  async function worker() {
    while (cursor < jobs.length) {
      const job = jobs[cursor]; cursor += 1;
      const task = tasks.find((t) => t.id === job.taskId);
      runs.push({ rep: job.rep, ...(await runFactorialArm(task, job.arm)) });
      process.stderr.write(`[factorial] ${runs.length}/${jobs.length} ${job.taskId} ${job.arm}\n`);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  const summary = {};
  for (const arm of factorialArms) {
    const armRuns = runs.filter((r) => r.arm === arm);
    const bytes = armRuns.map((r) => r.protocolBytes);
    summary[arm] = {
      n: armRuns.length,
      medianProtocolBytes: median(bytes),
      medianCi95: bootstrapMedianCi(bytes),
      medianCommands: median(armRuns.map((r) => r.commands)),
      medianWallMs: median(armRuns.map((r) => r.wallMs)),
      qualityScoreMedian: median(armRuns.map((r) => r.quality.score)),
      closePassRate: armRuns.filter((r) => r.quality.closePass).length / armRuns.length,
      digests: [...new Set(armRuns.map((r) => r.quality.digest))].length,
    };
  }
  const digestParity = taskIds.every((taskId) => new Set(runs.filter((r) => r.task === taskId).map((r) => r.quality.digest)).size === 1);
  const output = {
    schema: 'aegis.factorial_protocol_ab.v1',
    generatedBy: 'benchmarks/flow/run_mechanical_ab.mjs --factorial',
    scope: 'Mechanical/protocol proof: identical fixture, injected invalid contract, identical real implementation, harness seal. Live model token cost unavailable in this environment (see simple.md); protocolBytes = brief + authoring artifact + CLI stdout/stderr + handoff.',
    repsPerCell: reps, tasks: taskIds, arms: factorialArms, digestParity, summary, runs,
  };
  const serialized = `${JSON.stringify(output, null, 2)}\n`;
  if (out) { writeFileSync(resolve(out), serialized); process.stdout.write(`[AEGIS][FACTORIAL] wrote ${out}\n`); }
  process.stdout.write(`${JSON.stringify({ digestParity, summary }, null, 2)}\n`);
}


function parseArgs(argv) {
  if (argv[0] === '--materialize') {
    if (argv.length !== 3) throw new Error('usage: --materialize <taskId> <dir>');
    return { materializeTask: argv[1], materializeDir: argv[2] };
  }
  if (argv[0] === '--prepare-sealed') {
    if (argv.length !== 4) throw new Error('usage: --prepare-sealed <taskId> <dir> <legacy|data>');
    return { prepareSealed: { taskId: argv[1], dir: argv[2], mode: argv[3] } };
  }
  if (argv[0] === '--prepare-pilot') {
    if (argv.length !== 4) throw new Error('usage: --prepare-pilot <taskId> <dir> <legacy|redesign>');
    return { preparePilot: { taskId: argv[1], dir: argv[2], arm: argv[3] } };
  }
  if (argv[0] === '--seal-pilot') {
    if (argv.length !== 3) throw new Error('usage: --seal-pilot <taskId> <dir>');
    return { sealPilot: { taskId: argv[1], dir: argv[2] } };
  }
  if (argv[0] === '--factorial') {
    const reps = Number(argv[1] ?? 10);
    const outIndex = argv.indexOf('--out');
    return { factorial: { reps, out: outIndex === -1 ? null : argv[outIndex + 1] } };
  }
  let out = null;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--out') {
      out = argv[index + 1];
      index += 1;
    } else {
      throw new Error(`unknown_flag:${argv[index]}`);
    }
  }
  return { out };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.factorial) { await runFactorial(args.factorial.reps, args.factorial.out); return; }
  if (args.materializeTask) {
    materialize(args.materializeTask, args.materializeDir);
    return;
  }
  if (args.prepareSealed) {
    await prepareSealed(args.prepareSealed.taskId, args.prepareSealed.dir, args.prepareSealed.mode);
    return;
  }
  if (args.preparePilot) {
    preparePilot(args.preparePilot.taskId, args.preparePilot.dir, args.preparePilot.arm);
    return;
  }
  if (args.sealPilot) {
    await sealPilot(args.sealPilot.taskId, args.sealPilot.dir);
    return;
  }
  const results = tasks.map((task) => ({
    id: task.id,
    demand: task.demand,
    modes: { legacy: runMode(task, 'legacy'), data: runMode(task, 'data') },
  }));
  const output = {
    schema: 'aegis.ab_mechanical.v1',
    generatedBy: 'benchmarks/flow/run_mechanical_ab.mjs',
    deterministicScope: 'briefBytes, artifactBytes, CLI codes/fixHint/fieldPointer, gateEvents, next state; model tokens/steps require live sessions',
    liveProtocol: {
      materialize: 'node benchmarks/flow/run_mechanical_ab.mjs --materialize <taskId> <dir>',
      measure: 'node benchmarks/flow/measure_session.mjs --plan <live-plan.json> --out <metrics.json>',
    },
    tasks: results,
  };
  const serialized = `${JSON.stringify(output, null, 2)}\n`;
  if (args.out) {
    const outPath = resolve(args.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serialized, 'utf8');
    process.stdout.write(`[AEGIS][AB] wrote ${outPath} (${results.length} task(s))\n`);
  } else {
    process.stdout.write(serialized);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`[AEGIS][AB] ERROR ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
