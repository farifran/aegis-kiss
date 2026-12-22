import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { parseContractJson, renderContractMarkdown, toDecisionAuthoring } from '../../lib/contract_json.mjs';
import { GATE_EVENT_PREFIX, GATE_EVENT_SCHEMA } from '../../lib/gate_event.mjs';
import { executeVerifyContract } from '../../lib/human_seal.mjs';
import { codingAgentEnvVars } from '../../lib/subprocess_env.mjs';
import { resolveRuntimePaths } from '../../lib/workspace_observer.mjs';

export const rootDir = resolve(import.meta.dirname, '../../..');

const codingAgentEnvSet = new Set(codingAgentEnvVars);

export function humanEnvFor(dir) {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !codingAgentEnvSet.has(key)),
  );
  return { ...clean, AEGIS_ROOT: dir, AEGIS_MCP_HOME: resolve(dir, '.aegis-test-home') };
}

export function initGitRepo(dir, options = {}) {
  const {
    initArgs = ['-q'],
    email = 'test@example.com',
    name = 'Test',
    add = ['.'],
    message = 'init',
    env,
    stdio,
  } = options;
  const gitOpts = { cwd: dir, ...(env ? { env } : {}), ...(stdio ? { stdio } : {}) };
  execFileSync('git', ['init', ...initArgs], gitOpts);
  if (email !== null) execFileSync('git', ['config', 'user.email', email], gitOpts);
  if (name !== null) execFileSync('git', ['config', 'user.name', name], gitOpts);
  if (add === null) return;
  execFileSync('git', ['add', ...add], gitOpts);
  execFileSync('git', ['commit', '-q', '-m', message], gitOpts);
}

export function runAegisCli(repoDir, args, env = humanEnvFor(repoDir)) {
  const cli = resolve(rootDir, 'lib/aegis_cli.mjs');
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repoDir,
    env,
    encoding: 'utf8',
  });
}

/**
 * Executa `verify-contract` diretamente contra `executeVerifyContract` com TTY e confirmação
 * injetados — zero backdoor em produção, mesmo contrato de retorno `{ status, stdout, stderr }`.
 * @param {string} repoDir
 * @param {{
 *   args?: string[],
 *   env?: Record<string, string | undefined>,
 *   stdinIsTTY?: boolean,
 *   stdoutIsTTY?: boolean,
 *   stderrIsTTY?: boolean,
 *   answer?: string,
 *   readConfirmation?: ((prompt: string) => Promise<string> | string) | null,
 * }} [options]
 */
export async function sealContractInTest(repoDir, {
  args = [],
  env = humanEnvFor(repoDir),
  stdinIsTTY = true,
  stdoutIsTTY = true,
  stderrIsTTY = true,
  answer = 's',
  readConfirmation = null,
} = {}) {
  const stdoutChunks = [];
  const stderrChunks = [];
  const status = await executeVerifyContract({
    paths: resolveRuntimePaths(repoDir),
    args,
    env,
    stdinIsTTY,
    stdoutIsTTY,
    stderrIsTTY,
    readConfirmation: readConfirmation ?? (async () => answer),
    writeStdout: (chunk) => { stdoutChunks.push(String(chunk)); },
    writeStderr: (chunk) => { stderrChunks.push(String(chunk)); },
  });
  return {
    status,
    stdout: stdoutChunks.join(''),
    stderr: stderrChunks.join(''),
  };
}

export function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

export function commitAll(dir, message) {
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', message]);
}

export function writeFileDeep(baseDir, relPath, content) {
  const target = resolve(baseDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** Repo temporário com `src/calc.ts` + teste, config mínima e commit inicial. */
export function createCalcTsRepo(prefix) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  writeFileSync(resolve(repo, 'src/calc.ts'), 'export function calculateTax(amount: number): number {\n  if (!Number.isFinite(amount) || amount < 0) return 0;\n  return amount * 0.1;\n}\n');
  writeFileSync(resolve(repo, 'src/calc.test.ts'), 'export const ok = true;\n');
  initGitRepo(repo);
  return repo;
}

/**
 * Dados internos de contrato para fixtures (única autoria; o `.md` é só
 * render). Aceita arquivos como `'src/a.mjs'` / `'src/novo.mjs:novo'` e
 * cenários como `[kind, title, given, when, then]` (4-tupla de fixture
 * ganha kind main/failure por posição). Valores inválidos explícitos
 * (risco, listas vazias, campos ausentes) são preservados como dados
 * para os casos negativos.
 */
export function contractData({
  scope = ['Ajustar módulo.'],
  authorizedFiles = [],
  outOfScope = [],
  decisions = [],
  risk = 'normal',
  scenarios = [
    ['main', 'caso um', 'entrada um', 'executa', 'retorna um'],
    ['failure', 'caso dois', 'entrada dois', 'executa', 'retorna dois'],
  ],
} = {}) {
  return {
    schema: 'aegis.contract_semantics.v1',
    scope,
    authorizedFiles: Array.isArray(authorizedFiles)
      ? authorizedFiles.map((file) => {
        if (typeof file !== 'string') return { ...file };
        const isNew = /(?::(?:novo|new)|\s\[(?:novo|new)\])$/iu.test(file);
        const path = file.replace(/(?::(?:novo|new)|\s\[(?:novo|new)\])$/iu, '');
        return { path, isNew };
      })
      : authorizedFiles,
    outOfScope,
    decisions,
    risk,
    scenarios: Array.isArray(scenarios)
      ? scenarios.map((scenario, index) => {
        if (!Array.isArray(scenario)) {
          return { kind: index === 0 ? 'main' : 'failure', ...scenario };
        }
        const [kind, title, given, when, then] = scenario.length === 5
          ? scenario
          : [index === 0 ? 'main' : 'failure', ...scenario];
        return { id: `AC-${index + 1}`, kind, title, given, when, then };
      })
      : scenarios,
  };
}

function isRenderableContractData(data) {
  return Boolean(data)
    && Array.isArray(data.scope) && data.scope.every((item) => typeof item === 'string')
    && Array.isArray(data.authorizedFiles)
    && data.authorizedFiles.every((file) => file && typeof file.path === 'string')
    && Array.isArray(data.outOfScope) && Array.isArray(data.decisions)
    && Array.isArray(data.scenarios)
    && data.scenarios.every((scenario) => scenario
      && ['id', 'title', 'given', 'when', 'then'].every((key) => typeof scenario[key] === 'string'));
}

/**
 * Grava o par do contrato: `contract.json` na forma de autoria (fonte) +
 * `contract.md` renderizado somente leitura, a partir de qualquer um dos
 * dois caminhos irmãos. Dados internos renderizáveis são projetados na
 * forma de autoria; dados crus/inválidos vão para o JSON como estão (o
 * render vira placeholder, nunca é parseado). Retorna os dados recebidos.
 */
export function writeContractFixture(contractPath, data) {
  const jsonPath = contractPath.endsWith('.md') ? contractPath.replace(/\.md$/u, '.json') : contractPath;
  const mdPath = contractPath.endsWith('.json') ? contractPath.replace(/\.json$/u, '.md') : contractPath;
  mkdirSync(dirname(jsonPath), { recursive: true });
  const renderable = isRenderableContractData(data);
  const internal = renderable
    ? {
      ...data,
      scenarios: data.scenarios.map((scenario, index) => ({
        kind: index === 0 ? 'main' : 'failure', ...scenario,
      })),
    }
    : null;
  const authoring = internal ? toDecisionAuthoring(internal) : data;
  // Risco inválido explícito de fixture negativa não pode ser omitido.
  if (internal && data.risk !== undefined && data.risk !== 'normal') authoring.risk = data.risk;
  writeFileSync(jsonPath, `${JSON.stringify(authoring, null, 2)}\n`);
  let markdown = '<!-- Render indisponível: contract.json inválido. -->\n';
  if (internal) markdown = renderContractMarkdown(internal);
  else {
    const parsed = parseContractJson(JSON.stringify(data));
    if (parsed.ok) markdown = renderContractMarkdown(parsed.data);
  }
  writeFileSync(mdPath, markdown);
  return data;
}

/** Atalho: grava `contract.json`+render em `.harness/runtime/` do repo. */
export function writeContractInRepo(repo, data) {
  return writeContractFixture(resolve(repo, '.harness/runtime/contract.md'), data);
}

/** Contrato JSON válido para o fixture `src/calc.mjs` (risco normal, AC-1/AC-2). */
export function validCalcContractData(overrides = {}) {
  return contractData({
    scope: ['Ajustar add em src/calc.mjs.'],
    authorizedFiles: ['src/calc.mjs', 'src/calc.test.mjs'],
    scenarios: [
      ['main', 'soma positivos', 'dois inteiros positivos', 'add(2, 3) é chamado', 'retorna 5'],
      ['boundary', 'soma com zero', 'inteiro e zero', 'add(4, 0) é chamado', 'retorna 4'],
    ],
    ...overrides,
  });
}

/** Render Markdown do contrato calc (somente leitura; órfão sem JSON é rejeitado). */
export function validCalcContractText() {
  return renderContractMarkdown(validCalcContractData());
}

/** Brief + contrato válido + review + selo + implementação + check verde no fixture calc. */
export async function sealAndCheckCalcRepo(repo) {
  assert.equal(runAegisCli(repo, ['brief', 'ajustar add em src/calc.mjs']).status, 0);
  writeContractInRepo(repo, validCalcContractData());
  assert.equal(runAegisCli(repo, ['record-review', 'PASS']).status, 0);
  assert.equal((await sealContractInTest(repo)).status, 0);
  writeFileDeep(repo, 'src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
  writeFileDeep(repo, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
    "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); assert.equal(add(0, 0), 0); });",
  ].join('\n') + '\n');
  const checkRes = runAegisCli(repo, ['check']);
  assert.equal(checkRes.status, 0, checkRes.stdout + checkRes.stderr);
}

const SYSTEM_PREFIXES = [
  'lib/', '.agents/', '.opencode/', 'docs/', 'tools/', 'bin/',
  'node_modules/@farifran/aegis/',
];
const SYSTEM_FILES = new Set([
  'README.md', 'README.en.md', 'ARCHITECTURE.md', 'aegis',
]);

/** Classifica uma leitura do modelo: 'system' | 'runtime' | 'product'. */
export function classifyModelRead(rawPath) {
  const path = String(rawPath ?? '').replaceAll('\\', '/').replace(/^\.\//u, '');
  if (path.startsWith('.harness/runtime/')) return 'runtime';
  if (SYSTEM_FILES.has(path)) return 'system';
  if (SYSTEM_PREFIXES.some((prefix) => path.startsWith(prefix))) return 'system';
  return 'product';
}

/** Instrumento da Fase 0: conta leituras por classe a partir de um trace. */
export function countSystemReads(trace) {
  const counts = { system: 0, runtime: 0, product: 0 };
  for (const entry of trace) counts[classifyModelRead(entry)] += 1;
  return counts;
}

// Parser estrito de linhas [AEGIS][EVENT] — só os testes consomem; fora do
// código shipped (o emissor é lib/lib/gate_event.mjs).
function isPlainObjectForGateEvent(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isValidGateEventHeader(parsed) {
  return parsed['schema'] === GATE_EVENT_SCHEMA
    && parsed['ok'] === false
    && isNonEmptyString(parsed['command'])
    && isNonEmptyString(parsed['gate'])
    && isNonEmptyString(parsed['code']);
}

function normalizeCodesField(rawCodes) {
  if (rawCodes === undefined) return { ok: true, codes: null };
  if (!Array.isArray(rawCodes) || rawCodes.some((value) => !isNonEmptyString(value))) return { ok: false, codes: null };
  return { ok: true, codes: rawCodes.length > 0 ? [...rawCodes] : null };
}

/**
 * @param {unknown} parsed
 * @returns {{ schema: string, command: string, gate: string, ok: false, code: string, fixHint: string | null, codes?: string[] } | null}
 */
function normalizeParsedGateEvent(parsed) {
  if (!isPlainObjectForGateEvent(parsed) || !isValidGateEventHeader(parsed)) return null;
  const fixHint = parsed['fixHint'];
  if (fixHint !== null && typeof fixHint !== 'string') return null;
  const normalizedCodes = normalizeCodesField(parsed['codes']);
  if (!normalizedCodes.ok) return null;
  const event = {
    schema: GATE_EVENT_SCHEMA,
    command: /** @type {string} */ (parsed['command']),
    gate: /** @type {string} */ (parsed['gate']),
    ok: /** @type {false} */ (false),
    code: /** @type {string} */ (parsed['code']),
    fixHint,
  };
  if (normalizedCodes.codes) event.codes = normalizedCodes.codes;
  return event;
}

/**
 * @param {string} line
 * @returns {{ schema: string, command: string, gate: string, ok: false, code: string, fixHint: string | null, codes?: string[] } | null}
 */
function parseGateEventLine(line) {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(GATE_EVENT_PREFIX)) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed.slice(GATE_EVENT_PREFIX.length).trim());
  } catch {
    return null;
  }
  return normalizeParsedGateEvent(parsed);
}

/**
 * Extrai somente linhas `[AEGIS][EVENT]` com JSON válido no schema versionado.
 * Linhas malformadas ou com campos inválidos são ignoradas (parser estrito).
 * @param {unknown} text
 * @returns {Array<{ schema: string, command: string, gate: string, ok: false, code: string, fixHint: string | null, codes?: string[] }>}
 */
export function parseGateEvents(text) {
  if (typeof text !== 'string' || !text.includes(GATE_EVENT_PREFIX)) return [];
  const events = [];
  for (const line of text.split(/\r?\n/gu)) {
    const event = parseGateEventLine(line);
    if (event) events.push(event);
  }
  return events;
}
