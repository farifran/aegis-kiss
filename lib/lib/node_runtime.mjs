import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import process from 'node:process';
import { buildSanitizedEnv, sanitizePathEnv } from './subprocess_env.mjs';
import {
  isEditableProductPath,
  isScopeIgnoredPath,
  loadProjectConfig,
  resolveSourceRoots,
} from './workspace_observer.mjs';
import { isHarnessRuntimePath, parseGitPorcelainZ, runGitStatusPorcelain } from './review_delta.mjs';

function readNodeMajorVersion(candidate) {
  if (!existsSync(candidate)) return 0;
  try {
    const version = execFileSync(candidate, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      env: buildSanitizedEnv(null, { baseEnv: {} }),
    });
    const major = Number.parseInt(version, 10);
    return Number.isInteger(major) && major > 0 ? major : 0;
  } catch {
    return 0;
  }
}

function extractEnvPath(env) {
  return env && typeof env === 'object' && typeof env['PATH'] === 'string' ? env['PATH'] : '';
}

function findAlternateNodeRuntime(safePath, curDir, readMajor) {
  const bin = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of safePath.split(delimiter)) {
    if (!dir || dir === curDir) continue;
    const altMajor = readMajor(resolve(dir, bin));
    if (altMajor >= 22) return { preferredDir: dir, major: altMajor };
  }
  return null;
}

/**
 * @param {{
 *   env?: Record<string, string | undefined> | null,
 *   currentMajor?: number,
 *   execPath?: string,
 *   readMajor?: (candidate: string) => number,
 * }} [options]
 */
export function probeLocalNodeRuntime(options = {}) {
  const {
    env = process.env,
    currentMajor = Number.parseInt(process.versions.node, 10),
    execPath = process.execPath,
    readMajor = readNodeMajorVersion,
  } = options;
  const safeMajor = Number.isInteger(currentMajor) ? currentMajor : Number.parseInt(process.versions.node, 10);
  if (safeMajor >= 22) return { preferredDir: null, major: safeMajor };
  const safePath = sanitizePathEnv(extractEnvPath(env));
  if (!safePath) return { preferredDir: null, major: safeMajor };
  return findAlternateNodeRuntime(safePath, dirname(execPath), readMajor) ?? { preferredDir: null, major: safeMajor };
}

function prependPreferredPathDir(rawPath, preferredDir, curDir) {
  const dirs = rawPath.split(delimiter).filter(Boolean);
  return [preferredDir, ...dirs.filter((d) => d !== preferredDir && d !== curDir)].join(delimiter);
}

function appendNodeWebstorageFlag(env, major) {
  const curNodeOpts = env['NODE_OPTIONS'] ?? '';
  if (major >= 25 && !curNodeOpts.includes('webstorage')) {
    env['NODE_OPTIONS'] = `${curNodeOpts ? `${curNodeOpts} ` : ''}--no-experimental-webstorage`;
  }
}

/**
 * @param {Record<string, string | null | undefined> | null} [overrides]
 * @param {{
 *   baseEnv?: Record<string, string | undefined> | null,
 *   nodeRuntime?: { preferredDir: string | null, major: number } | null,
 *   execPath?: string,
 * }} [options]
 */
export function buildChildNodeEnv(overrides = null, options = {}) {
  const { baseEnv = process.env, nodeRuntime = null, execPath = process.execPath } = options;
  const env = buildSanitizedEnv(overrides, { baseEnv });
  const runtime = nodeRuntime ?? probeLocalNodeRuntime({ env, execPath });
  if (runtime.preferredDir) {
    env['PATH'] = prependPreferredPathDir(env['PATH'] ?? '', runtime.preferredDir, dirname(execPath));
  }
  appendNodeWebstorageFlag(env, runtime.major);
  return env;
}

/**
 * @param {{
 *   env?: Record<string, string | undefined> | null,
 *   currentMajor?: number,
 *   execPath?: string,
 *   readMajor?: (candidate: string) => number,
 * }} [options]
 */
export function describeLocalNodeRuntime(options = {}) {
  const { preferredDir, major } = probeLocalNodeRuntime(options);
  const envPrefix = [
    preferredDir ? `PATH="${preferredDir}${delimiter}$PATH"` : null,
    major >= 25 ? 'NODE_OPTIONS="--no-experimental-webstorage"' : null,
  ].filter(Boolean).join(' ');
  return { preferredDir, major, envPrefix: envPrefix || null };
}

export function listDirtyPathsOutsideProduct(repositoryRoot) {
  const statusRes = runGitStatusPorcelain(repositoryRoot);
  if (!statusRes.ok || !statusRes.output) return [];
  const cfg = loadProjectConfig(repositoryRoot);
  const sourceRoots = resolveSourceRoots(repositoryRoot);
  const { entries } = parseGitPorcelainZ(statusRes.output);
  return entries
    .map((e) => e.path)
    .filter((p) => !isHarnessRuntimePath(p) && !isScopeIgnoredPath(p) && !isEditableProductPath(p, sourceRoots, cfg.protectedPaths));
}
