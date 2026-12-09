import { delimiter, isAbsolute } from 'node:path';
import process from 'node:process';

export const defaultGitTimeoutMs = 15_000;

export const defaultSubprocessEnvAllowlist = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'TZ',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'SYSTEMROOT',
  'PATHEXT',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'GOCACHE',
  'GOPATH',
  'GOMODCACHE',
  'GOROOT',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'VIRTUAL_ENV',
]);

export const codingAgentEnvVars = Object.freeze([
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'CURSOR_AGENT',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'AI_AGENT',
  'OPENCODE',
  'GEMINI_CLI',
  'CLINE_ACTIVE',
  'WINDSURF_AGENT',
  'AIDER_MODEL',
]);

const forbiddenEnvKeys = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecordObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeEnvKey(key) {
  return typeof key === 'string' && key.length > 0 && !forbiddenEnvKeys.has(key);
}

/**
 * Remove entradas vazias ou não-absolutas de PATH para mitigar PATH hijacking relativo.
 * @param {unknown} rawPath
 * @param {string} [pathDelimiter]
 */
export function sanitizePathEnv(rawPath, pathDelimiter = delimiter) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return '';
  return rawPath
    .split(pathDelimiter)
    .filter((entry) => entry.length > 0 && isAbsolute(entry))
    .join(pathDelimiter);
}

/**
 * @param {Map<string, string>} envMap
 * @param {Record<string, string | null | undefined> | null | undefined} overrides
 */
function applyTrustedOverrides(envMap, overrides) {
  if (!isRecordObject(overrides)) return;
  for (const [key, raw] of Object.entries(overrides)) {
    if (!isSafeEnvKey(key)) continue;
    if (raw === null || raw === undefined) {
      envMap.delete(key);
    } else if (typeof raw === 'string') {
      envMap.set(key, key === 'PATH' ? sanitizePathEnv(raw) : raw);
    }
  }
}

/**
 * @param {Record<string, unknown>} opts
 * @returns {Record<string, unknown> | null}
 */
function resolveBaseEnv(opts) {
  if (opts['baseEnv'] === undefined) return process.env;
  return isRecordObject(opts['baseEnv']) ? opts['baseEnv'] : null;
}

/**
 * @param {Map<string, string>} envMap
 * @param {Record<string, unknown> | null} sourceEnv
 * @param {readonly string[]} allowlist
 */
function copyAllowedBaseEnv(envMap, sourceEnv, allowlist) {
  if (!sourceEnv) return;
  for (const key of allowlist) {
    if (!isSafeEnvKey(key) || !Object.hasOwn(sourceEnv, key)) continue;
    const raw = sourceEnv[key];
    if (typeof raw !== 'string') continue;
    envMap.set(key, key === 'PATH' ? sanitizePathEnv(raw) : raw);
  }
}

/**
 * Constrói um ambiente fail-closed para subprocessos copiando apenas chaves permitidas de `baseEnv`
 * (filtrando entradas relativas de `PATH`) e aplicando `overrides` explícitos do harness.
 * @param {Record<string, string | null | undefined> | null} [overrides]
 * @param {{
 *   baseEnv?: Record<string, string | undefined> | null,
 *   allowlist?: readonly string[],
 * }} [options]
 * @returns {Record<string, string>}
 */
export function buildSanitizedEnv(overrides = null, options = {}) {
  const opts = isRecordObject(options) ? options : {};
  const sourceEnv = resolveBaseEnv(opts);
  const allowlist = Array.isArray(opts['allowlist']) ? opts['allowlist'] : defaultSubprocessEnvAllowlist;

  /** @type {Map<string, string>} */
  const envMap = new Map();
  copyAllowedBaseEnv(envMap, sourceEnv, allowlist);
  applyTrustedOverrides(envMap, overrides);
  return Object.fromEntries(envMap);
}

/**
 * Constrói ambiente sanitizado para subprocessos `git`, descartando qualquer `GIT_*` herdado
 * do host e definindo `GIT_TERMINAL_PROMPT='0'` por padrão.
 * @param {Record<string, string | null | undefined> | null} [overrides]
 * @param {{
 *   baseEnv?: Record<string, string | undefined> | null,
 *   allowlist?: readonly string[],
 * }} [options]
 * @returns {Record<string, string>}
 */
export function buildSanitizedGitEnv(overrides = null, options = {}) {
  /** @type {Map<string, string>} */
  const envMap = new Map(Object.entries(buildSanitizedEnv(null, options)));
  envMap.set('GIT_TERMINAL_PROMPT', '0');
  applyTrustedOverrides(envMap, overrides);
  return Object.fromEntries(envMap);
}
