import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { parseContractJson, renderContractMarkdown } from '../../lib/lib/contract_json.mjs';
import { parseGateEvents } from '../../lib/lib/gate_event.mjs';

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
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(task.decision, null, 2)}\n`);
    const applied = runCli(repo, ['apply', '--json']);
    const verified = runCli(repo, ['verify-contract', '--dry-run', '--json']);
    const next = runCli(repo, ['next', '--json']);
    return {
      briefBytes,
      artifactBytes: {
        decisionJson: fileBytes(repo, '.harness/runtime/decision.json'),
        contractJson: fileBytes(repo, '.harness/runtime/contract.json'),
        contractMd: fileBytes(repo, '.harness/runtime/contract.md'),
      },
      invalid: summarizeInvalid(invalidResult),
      valid: {
        status: applied.status,
        code: applied.payload?.code ?? null,
        semanticDigest: applied.payload?.contractSemanticDigest ?? null,
        verifyStatus: verified.status,
        verifyCode: verified.payload?.code ?? null,
      },
      next: { state: next.payload?.state ?? null, actor: next.payload?.actor ?? null },
      commandCount: 5,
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

function parseArgs(argv) {
  if (argv[0] === '--materialize') {
    if (argv.length !== 3) throw new Error('usage: --materialize <taskId> <dir>');
    return { materializeTask: argv[1], materializeDir: argv[2] };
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

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.materializeTask) {
    materialize(args.materializeTask, args.materializeDir);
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
  main();
} catch (error) {
  process.stderr.write(`[AEGIS][AB] ERROR ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
