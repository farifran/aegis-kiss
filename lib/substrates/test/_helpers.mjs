import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { renderContractMarkdown } from '../../lib/contract_json.mjs';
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
 * Dados canônicos de contrato JSON para fixtures (única autoria; o `.md` é
 * só render). Aceita formas compactas: arquivos como `'src/a.mjs'` /
 * `'src/novo.mjs:novo'` e cenários como `[title, given, when, then]`.
 * Valores inválidos explícitos (risco, listas vazias, IDs duplicados,
 * campos ausentes) são preservados como dados para os casos negativos.
 */
export function contractData({
  scope = ['Ajustar módulo.'],
  authorizedFiles = [],
  outOfScope = [],
  decisions = [],
  risk = 'normal',
  scenarios = [
    ['caso um', 'entrada um', 'executa', 'retorna um'],
    ['caso dois', 'entrada dois', 'executa', 'retorna dois'],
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
      ? scenarios.map((scenario, index) => (Array.isArray(scenario)
        ? { id: `AC-${index + 1}`, title: scenario[0], given: scenario[1], when: scenario[2], then: scenario[3] }
        : { ...scenario }))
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
 * Grava o par do contrato JSON-only: `contract.json` (fonte) + `contract.md`
 * renderizado somente leitura, a partir de qualquer um dos dois caminhos
 * irmãos. Dados crus/inválidos vão para o JSON como estão (o render vira
 * placeholder, nunca é parseado). Retorna os dados gravados.
 */
export function writeContractFixture(contractPath, data) {
  const jsonPath = contractPath.endsWith('.md') ? contractPath.replace(/\.md$/u, '.json') : contractPath;
  const mdPath = contractPath.endsWith('.json') ? contractPath.replace(/\.json$/u, '.md') : contractPath;
  mkdirSync(dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(data, null, 2)}\n`);
  writeFileSync(mdPath, isRenderableContractData(data)
    ? renderContractMarkdown(data)
    : '<!-- Render indisponível: contract.json inválido. -->\n');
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
      ['soma positivos', 'dois inteiros positivos', 'add(2, 3) é chamado', 'retorna 5'],
      ['soma com zero', 'inteiro e zero', 'add(4, 0) é chamado', 'retorna 4'],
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
