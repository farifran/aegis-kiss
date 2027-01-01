import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultMaxDirtyDigestBytes } from './safe_fs.mjs';
import { execFileSyncResolved } from './spawn_command.mjs';
import { buildSanitizedGitEnv, defaultGitTimeoutMs } from './subprocess_env.mjs';

const treeShaPattern = /^[0-9a-f]{40,64}$/u;
const gitMaxBufferBytes = 10 * 1024 * 1024;
const runtimeRoot = '.harness/runtime';

function hasRealIndexFile(repositoryRoot, timeoutMs, shared) {
  const indexPath = shared?.realIndexPath ?? resolveGitPaths(repositoryRoot, ['index'], timeoutMs)?.[0] ?? '';
  return existsSync(indexPath);
}

function collectCachedOutput(run, hasHead) {
  if (!hasHead) return { ok: true, output: '' };
  const cached = run(['diff-index', '--cached', '--name-only', '-z', 'HEAD']);
  return cached.ok ? cached : null;
}

/**
 * @typedef {{
 *   GIT_INDEX_FILE: string,
 *   GIT_OBJECT_DIRECTORY: string,
 *   GIT_OPTIONAL_LOCKS: string,
 * }} TempGitEnv
 */

/**
 * @typedef {{
 *   repositoryRoot: string,
 *   env: TempGitEnv,
 *   safetyArgs: string[],
 *   realIndexPath: string | null,
 *   timeoutMs: number,
 * }} TempTreeContext
 */

/**
 * Executa git com ambiente sanitizado e timeout explícito (sem shell).
 * @param {string[]} args
 * @param {string} cwd
 * @param {TempGitEnv | null} envOverrides
 * @param {number} timeoutMs
 */
function execGit(args, cwd, envOverrides, timeoutMs) {
  try {
    const output = execFileSyncResolved('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer: gitMaxBufferBytes,
      env: buildSanitizedGitEnv(envOverrides ? { ...envOverrides } : null),
    });
    return { ok: true, output };
  } catch {
    return { ok: false, output: '' };
  }
}

/**
 * @param {unknown} output
 * @returns {string | null}
 */
function parseTreeSha(output) {
  const value = String(output ?? '').trim().toLowerCase();
  return treeShaPattern.test(value) ? value : null;
}

function isRuntimePath(relPath) {
  return relPath === runtimeRoot || String(relPath).startsWith(`${runtimeRoot}/`);
}

/**
 * Neutraliza hooks/fsmonitor e filtros clean/smudge/process configurados no repositório
 * para que comandos de plumbing não executem comandos arbitrários do repo.
 * @param {string} repositoryRoot
 * @param {number} timeoutMs
 * @returns {string[] | null}
 */
function buildSafetyConfigArgs(repositoryRoot, timeoutMs) {
  const res = execGit(['config', '--get-regexp', '--name-only', '^filter\\.'], repositoryRoot, null, timeoutMs);
  const names = new Set();
  if (res.ok) {
    for (const rawLine of res.output.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^filter\.(.+)\.(?:clean|smudge|process|required)$/u);
      if (!match || !match[1]) continue;
      const name = match[1];
      if (!/^[A-Za-z0-9_.-]+$/u.test(name)) return null;
      names.add(name);
    }
  }
  const args = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
  for (const name of [...names].sort()) {
    args.push(
      '-c', `filter.${name}.clean=`,
      '-c', `filter.${name}.smudge=`,
      '-c', `filter.${name}.process=`,
      '-c', `filter.${name}.required=false`,
    );
  }
  return args;
}

/**
 * Resolve vários git-paths numa única invocação rev-parse (uma linha por path).
 * @param {string} repositoryRoot
 * @param {string[]} gitPaths
 * @param {number} timeoutMs
 * @returns {(string | null)[] | null}
 */
function resolveGitPaths(repositoryRoot, gitPaths, timeoutMs) {
  const args = ['rev-parse', ...gitPaths.flatMap((gitPath) => ['--git-path', gitPath])];
  const res = execGit(args, repositoryRoot, null, timeoutMs);
  if (!res.ok) return null;
  const lines = res.output.replace(/\r\n/gu, '\n').replace(/\n$/u, '').split('\n');
  if (lines.length !== gitPaths.length) return null;
  return lines.map((line) => (line.trim() ? resolve(repositoryRoot, line.trim()) : null));
}

/**
 * Executa comando git somente-leitura com hooks/filtros do repo neutralizados.
 * @param {string[]} args
 * @param {{ repositoryRoot: string, timeoutMs?: number }} options
 * @returns {{ ok: boolean, output: string }}
 */
export function runSafeGitCommand(args, { repositoryRoot, timeoutMs = defaultGitTimeoutMs }) {
  const safetyArgs = buildSafetyConfigArgs(repositoryRoot, timeoutMs);
  if (!safetyArgs) return { ok: false, output: '' };
  return execGit([...safetyArgs, ...args], repositoryRoot, null, timeoutMs);
}

/**
 * @param {string} repositoryRoot
 * @param {number} timeoutMs
 * @param {{ safetyArgs: string[], realIndexPath: string } | null} [shared]
 * @returns {string[] | null}
 */
function collectWorktreePathOutputs(repositoryRoot, timeoutMs, shared = null) {
  const safetyArgs = shared?.safetyArgs ?? buildSafetyConfigArgs(repositoryRoot, timeoutMs);
  if (!safetyArgs) return null;
  const run = (args) => execGit([...safetyArgs, ...args], repositoryRoot, null, timeoutMs);
  const hasHead = run(['rev-parse', '--verify', 'HEAD']).ok;
  const diffFiles = run(['diff-files', '--name-only', '-z']);
  if (!diffFiles.ok && (hasHead || hasRealIndexFile(repositoryRoot, timeoutMs, shared))) return null;
  const untracked = run(['ls-files', '--others', '--exclude-standard', '-z']);
  if (!untracked.ok) return null;
  const cached = collectCachedOutput(run, hasHead);
  if (!cached) return null;
  return [diffFiles.ok ? diffFiles.output : '', untracked.output, cached.output];
}

/**
 * Lista caminhos alterados no worktree/index sem executar filtros do repositório.
 * Inclui staged, unstaged, deletados e untracked não ignorados.
 * @param {{ repositoryRoot: string, timeoutMs?: number }} options
 * @returns {string[] | null}
 */
export function listCheckWorktreePaths({ repositoryRoot, timeoutMs = defaultGitTimeoutMs }) {
  return listWorktreePathsWithShared(repositoryRoot, timeoutMs, null);
}

/** @param {string} repositoryRoot @param {number} timeoutMs @param {any} shared */
function listWorktreePathsWithShared(repositoryRoot, timeoutMs, shared) {
  const outputs = collectWorktreePathOutputs(repositoryRoot, timeoutMs, shared);
  if (!outputs) return null;
  const paths = new Set();
  for (const output of outputs) {
    for (const relPath of String(output ?? '').split('\0')) {
      if (relPath && !isRuntimePath(relPath)) paths.add(relPath);
    }
  }
  return [...paths].sort();
}

/**
 * @param {string[]} args
 * @param {TempTreeContext} context
 */
function runTempGit(args, context) {
  return execGit([...context.safetyArgs, ...args], context.repositoryRoot, context.env, context.timeoutMs);
}

/**
 * @param {TempTreeContext} context
 * @returns {string | null}
 */
function computeWorktreeFromTemp(context) {
  const headInit = runTempGit(['read-tree', 'HEAD'], context);
  if (!headInit.ok) {
    const emptyInit = runTempGit(['read-tree', '--empty'], context);
    if (!emptyInit.ok) return null;
  }
  const addRes = runTempGit(['add', '-A', '--', '.'], context);
  if (!addRes.ok) return null;
  const rmRes = runTempGit(['rm', '--cached', '-r', '--ignore-unmatch', '--', runtimeRoot], context);
  if (!rmRes.ok) return null;
  const treeRes = runTempGit(['write-tree'], context);
  return treeRes.ok ? parseTreeSha(treeRes.output) : null;
}

/**
 * @param {TempTreeContext} context
 * @returns {string | null}
 */
function computeStagedFromTemp(context) {
  const indexFile = context.env.GIT_INDEX_FILE;
  if (context.realIndexPath && existsSync(context.realIndexPath)) {
    try {
      copyFileSync(context.realIndexPath, indexFile);
    } catch {
      return null;
    }
  } else {
    const emptyInit = runTempGit(['read-tree', '--empty'], context);
    if (!emptyInit.ok) return null;
  }
  const treeRes = runTempGit(['write-tree'], context);
  return treeRes.ok ? parseTreeSha(treeRes.output) : null;
}

/**
 * @param {string} repositoryRoot
 * @param {number} maxDirtyBytes
 * @param {string[]} paths
 */
function dirtyPathsWithinByteLimit(repositoryRoot, maxDirtyBytes, paths) {
  for (const relPath of paths) {
    let stats;
    try {
      stats = lstatSync(resolve(repositoryRoot, relPath));
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) continue;
    if (!stats.isFile() || stats.size > maxDirtyBytes) return false;
  }
  return true;
}

/**
 * @param {string} repositoryRoot
 * @param {number} maxDirtyBytes
 * @param {number} timeoutMs
 */
function assertDirtySizesWithinLimit(repositoryRoot, maxDirtyBytes, timeoutMs, shared = null) {
  if (!Number.isInteger(maxDirtyBytes) || maxDirtyBytes <= 0) return false;
  const paths = listWorktreePathsWithShared(repositoryRoot, timeoutMs, shared);
  if (!paths) return false;
  return dirtyPathsWithinByteLimit(repositoryRoot, maxDirtyBytes, paths);
}

/**
 * Contexto compartilhado de UMA coleta: safety args, git-paths (objects+index
 * numa invocação) e temp dir/objetos únicos; índices separados por modo.
 * Sem cache entre chamadas — cada coleta cria e descarta o seu contexto.
 * @param {string} repositoryRoot
 * @param {number} timeoutMs
 */
function createTreeCollectContext(repositoryRoot, timeoutMs) {
  const safetyArgs = buildSafetyConfigArgs(repositoryRoot, timeoutMs);
  const gitPaths = resolveGitPaths(repositoryRoot, ['objects', 'index'], timeoutMs);
  const [repoObjects, realIndexPath] = gitPaths ?? [null, null];
  if (!safetyArgs || !repoObjects || !realIndexPath) return null;
  const tempDir = mkdtempSync(join(tmpdir(), 'aegis-git-tree-'));
  try {
    const tempObjects = join(tempDir, 'objects');
    mkdirSync(join(tempObjects, 'info'), { recursive: true });
    writeFileSync(join(tempObjects, 'info', 'alternates'), `${repoObjects}\n`);
    return { repositoryRoot, timeoutMs, safetyArgs, realIndexPath, tempDir, tempObjects };
  } catch {
    rmSync(tempDir, { recursive: true, force: true });
    return null;
  }
}

function contextForMode(shared, mode) {
  return {
    repositoryRoot: shared.repositoryRoot,
    timeoutMs: shared.timeoutMs,
    safetyArgs: shared.safetyArgs,
    realIndexPath: shared.realIndexPath,
    env: {
      GIT_INDEX_FILE: join(shared.tempDir, `${mode}-index`),
      GIT_OBJECT_DIRECTORY: shared.tempObjects,
      GIT_OPTIONAL_LOCKS: '0',
    },
  };
}

function disposeTreeCollectContext(shared) {
  try {
    rmSync(shared.tempDir, { recursive: true, force: true });
  } catch {
    /* Best-effort cleanup of the temporary git directory. */
  }
}

function computeWithSharedContext(mode, shared, maxDirtyBytes) {
  if (mode === 'worktree'
    && !assertDirtySizesWithinLimit(shared.repositoryRoot, maxDirtyBytes, shared.timeoutMs, shared)) {
    return null;
  }
  const context = contextForMode(shared, mode);
  return mode === 'worktree' ? computeWorktreeFromTemp(context) : computeStagedFromTemp(context);
}

/**
 * @param {'worktree' | 'staged'} mode
 * @param {string} repositoryRoot
 * @param {number} timeoutMs
 * @param {number} maxDirtyBytes
 * @returns {string | null}
 */
function computeSingleTreeSha(mode, repositoryRoot, timeoutMs, maxDirtyBytes) {
  let shared = null;
  try {
    shared = createTreeCollectContext(repositoryRoot, timeoutMs);
    return shared ? computeWithSharedContext(mode, shared, maxDirtyBytes) : null;
  } catch {
    return null;
  } finally {
    if (shared) disposeTreeCollectContext(shared);
  }
}

/**
 * Tree SHA do working tree efetivo (tracked + staged + unstaged + untracked não-ignorados),
 * excluindo `.harness/runtime/`. Usa índice/objetos temporários; nunca altera o repo real.
 * @param {{ repositoryRoot: string, timeoutMs?: number, maxDirtyBytes?: number }} options
 * @returns {string | null}
 */
export function computeWorktreeTreeSha({ repositoryRoot, timeoutMs = defaultGitTimeoutMs, maxDirtyBytes = defaultMaxDirtyDigestBytes }) {
  return computeSingleTreeSha('worktree', repositoryRoot, timeoutMs, maxDirtyBytes);
}

/**
 * Tree SHA do índice staged atual, lido por cópia temporária e objetos temporários.
 * @param {{ repositoryRoot: string, timeoutMs?: number }} options
 * @returns {string | null}
 */
export function computeStagedTreeSha({ repositoryRoot, timeoutMs = defaultGitTimeoutMs }) {
  return computeSingleTreeSha('staged', repositoryRoot, timeoutMs, defaultMaxDirtyDigestBytes);
}

/**
 * @param {{ repositoryRoot: string, timeoutMs?: number, maxDirtyBytes?: number }} options
 * @returns {{ ok: boolean, treeSha: string | null, stagedTreeSha: string | null }}
 */
export function collectCheckTreeShas({ repositoryRoot, timeoutMs = defaultGitTimeoutMs, maxDirtyBytes = defaultMaxDirtyDigestBytes }) {
  let shared = null;
  try {
    shared = createTreeCollectContext(repositoryRoot, timeoutMs);
    if (!shared) return { ok: false, treeSha: null, stagedTreeSha: null };
    const treeSha = computeWithSharedContext('worktree', shared, maxDirtyBytes);
    const stagedTreeSha = treeSha ? computeWithSharedContext('staged', shared, maxDirtyBytes) : null;
    return { ok: Boolean(treeSha && stagedTreeSha), treeSha, stagedTreeSha };
  } catch {
    return { ok: false, treeSha: null, stagedTreeSha: null };
  } finally {
    if (shared) disposeTreeCollectContext(shared);
  }
}

/**
 * Tree SHA da árvore do commit em HEAD (read-only).
 * @param {string} repositoryRoot
 * @param {{ timeoutMs?: number }} [options]
 * @returns {string | null}
 */
export function resolveHeadTreeSha(repositoryRoot, { timeoutMs = defaultGitTimeoutMs } = {}) {
  const res = execGit(['rev-parse', '--verify', 'HEAD^{tree}'], repositoryRoot, null, timeoutMs);
  return res.ok ? parseTreeSha(res.output) : null;
}
