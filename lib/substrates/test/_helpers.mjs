import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';
import { executeVerifyContract } from '../../lib/human_seal.mjs';
import { codingAgentEnvVars } from '../../lib/subprocess_env.mjs';
import { resolveRuntimePaths } from '../../lib/workspace_observer.mjs';

export const rootDir = resolve(import.meta.dirname, '../../..');

const codingAgentEnvSet = new Set(codingAgentEnvVars);

export function humanEnvFor(dir) {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !codingAgentEnvSet.has(key)),
  );
  return { ...clean, AEGIS_ROOT: dir };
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
