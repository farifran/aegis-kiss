import { execFileSync } from 'node:child_process';
import { basename, dirname, resolve, sep } from 'node:path';
import process from 'node:process';
import {
  computeContractDigest,
  extractAuthorizedPaths,
  extractContractRisk,
  extractScenarioIds,
  independentReviewError,
  readReviewStamp,
  readSafeContractText,
  validateContractStamp,
} from './contract_verifier.mjs';
import { aegisCommand } from './command_name.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';

export const stopCheckTimeoutMs = 240_000;
export const stopHookTimeoutSeconds = 300;
export const stopCheckMaxBufferBytes = 16 * 1024 * 1024;

const eventNameAliases = new Map([
  ['pretooluse', 'PreToolUse'],
  ['userpromptsubmit', 'UserPromptSubmit'],
  ['beforesubmitprompt', 'UserPromptSubmit'],
  ['stop', 'Stop'],
  ['precompact', 'PreCompact'],
]);

const shellToolNames = new Set(['run_command', 'bash', 'shell', 'terminal']);
const readOnlyToolNames = new Set([
  'read',
  'read_file',
  'view_file',
  'grep',
  'grep_search',
  'glob',
  'ls',
  'list_dir',
  'listdir',
  'semanticsearch',
  'websearch',
  'webfetch',
]);
const cursorEventNames = new Set(['preToolUse', 'beforeSubmitPrompt', 'stop', 'preCompact']);
const claudeEventNames = new Set(['PreToolUse', 'UserPromptSubmit', 'Stop', 'PreCompact']);

/**
 * Normaliza o nome de evento de hook vindo de Antigravity, Claude Code ou Cursor
 * para o conjunto canônico do Aegis (`PreToolUse`, `UserPromptSubmit`, `Stop`, `PreCompact`).
 * @param {unknown} rawName
 * @returns {'PreToolUse' | 'UserPromptSubmit' | 'Stop' | 'PreCompact' | null}
 */
export function normalizeHookEventName(rawName) {
  if (typeof rawName !== 'string') return null;
  const key = rawName.trim().toLowerCase();
  return /** @type {'PreToolUse' | 'UserPromptSubmit' | 'Stop' | 'PreCompact' | null} */ (eventNameAliases.get(key) ?? null);
}

function asRecord(value) {
  return value && typeof value === 'object' ? /** @type {Record<string, unknown>} */ (value) : null;
}

function firstStringField(record, keys, trimValue = false) {
  if (!record) return null;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string') {
      if (!trimValue) return val;
      if (val.trim().length > 0) return val.trim();
    }
  }
  return null;
}

/**
 * Extrai informações normalizadas de chamada de ferramenta de payloads de hook
 * de Antigravity (`toolCall.name`/`args`), Claude Code (`tool_name`/`tool_input`) ou Cursor.
 * @param {unknown} payload
 */
export function extractHookToolInfo(payload) {
  const data = asRecord(payload) ?? {};
  const toolCall = asRecord(data['toolCall']);
  const toolName = (firstStringField(toolCall, ['name'], true)
    ?? firstStringField(data, ['tool_name', 'toolName'], true)
    ?? '');
  const argObj = asRecord(toolCall?.['args'])
    ?? asRecord(data['tool_input'])
    ?? asRecord(data['toolInput'])
    ?? data;
  const command = firstStringField(argObj, ['CommandLine', 'command', 'cmd'], false);
  const targetPath = firstStringField(argObj, ['Path', 'TargetFile', 'file_path', 'filePath', 'path', 'targetFile'], true);
  const isShellTool = shellToolNames.has(toolName.toLowerCase()) || (command !== null && targetPath === null);
  return { toolName, command, targetPath, isShellTool };
}

/**
 * Extrai o texto do prompt do usuário em payloads `UserPromptSubmit` / `beforeSubmitPrompt`.
 * @param {unknown} payload
 * @returns {string | null}
 */
export function extractHookPromptText(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const data = /** @type {Record<string, unknown>} */ (payload);
  for (const key of ['prompt', 'user_prompt', 'text', 'message', 'content']) {
    if (typeof data[key] === 'string' && data[key].trim().length > 0) {
      return data[key];
    }
  }
  return null;
}

/**
 * Monta o resumo compacto do contrato selado para re-injeção em `PreCompact`,
 * garantindo que compactação de contexto nunca perca o contrato ativo nem a lista autorizada.
 * @param {{ repositoryRoot: string, contractPath: string, contractVerifiedPath: string }} options
 * @returns {string | null}
 */
export function buildPreCompactContext({ repositoryRoot, contractPath, contractVerifiedPath }) {
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status !== 'OK' || !contractRead.text) return null;
  const stampCheck = validateContractStamp({
    repositoryRoot,
    contractPath,
    stampPath: contractVerifiedPath,
  });
  if (!stampCheck.ok) return null;
  const authorized = Array.isArray(stampCheck.stamp?.authorizedPaths)
    ? stampCheck.stamp.authorizedPaths
    : extractAuthorizedPaths(contractRead.text).authorizedPaths;
  const scenarios = extractScenarioIds(contractRead.text);
  const { risk } = extractContractRisk(contractRead.text);
  const digestShort = computeContractDigest(contractRead.text).slice(0, 12);
  return [
    `[AEGIS][PRECOMPACT] Contrato selado ativo (digest ${digestShort}, risco: ${risk ?? 'normal'}).`,
    `Arquivos autorizados (${authorized.length}): ${authorized.join(', ') || '(nenhum)'}.`,
    `Cenários obrigatórios (${scenarios.length}): ${scenarios.join(', ') || '(nenhum)'}.`,
    `Preserve a fronteira do contrato e feche com \`${aegisCommand} check && ${aegisCommand} verify-staged\`.`,
  ].join('\n');
}

/**
 * Validação S4.1 pré-selo desacoplada de regex de transcript/IDE:
 * contratos de risco alto exigem carimbo válido em `.harness/runtime/contract-review.json`
 * casando com o digest atual do `contract.md` e com `independentReviewError` limpo.
 * @param {{ repositoryRoot: string, contractPath: string, reviewStampPath: string }} options
 * @returns {{ ok: boolean, code: string | null, reason: string | null, fixHint: string | null }}
 */
export function evaluatePreSealReviewGate({ repositoryRoot, contractPath, reviewStampPath }) {
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status !== 'OK' || !contractRead.text) {
    return { ok: true, code: null, reason: null, fixHint: null };
  }
  const { risk, error } = extractContractRisk(contractRead.text);
  if (risk !== 'high' && !error) {
    return { ok: true, code: null, reason: null, fixHint: null };
  }
  const currentDigest = computeContractDigest(contractRead.text);
  const stamp = readReviewStamp(reviewStampPath, { repositoryRoot });
  if (!stamp || stamp.contractDigest !== currentDigest) {
    const fixHint = `Execute revisão independente do contrato e registre o carimbo com ${aegisCommand} record-review PASS --reviewer <id> --review-digest <sha256> antes de pedir o selo humano.`;
    return {
      ok: false,
      code: 'INDEPENDENT_REVIEW_REQUIRED',
      reason: 'Contrato de risco alto pré-selo sem carimbo válido em .harness/runtime/contract-review.json para o digest atual.',
      fixHint,
    };
  }
  const indErr = independentReviewError({
    repositoryRoot,
    risk: 'high',
    verdict: stamp.verdict,
    reviewerId: stamp.reviewerId,
    reviewDigest: stamp.reviewDigest,
  });
  if (indErr) {
    return {
      ok: false,
      code: 'INDEPENDENT_REVIEW_REQUIRED',
      reason: indErr,
      fixHint: `Registre a revisão independente válida com ${aegisCommand} record-review PASS --reviewer <id> --review-digest <sha256>.`,
    };
  }
  return { ok: true, code: null, reason: null, fixHint: null };
}

/**
 * Detecta o dialeto do hook a partir do payload de entrada (`antigravity`, `claude` ou `cursor`).
 * @param {unknown} payload
 * @returns {'antigravity' | 'claude' | 'cursor'}
 */
export function detectHookDialect(payload) {
  const data = asRecord(payload);
  if (!data) return 'antigravity';
  if (typeof data['hookEventName'] === 'string') return 'antigravity';
  const snakeEvent = typeof data['hook_event_name'] === 'string' ? data['hook_event_name'].trim() : '';
  if (cursorEventNames.has(snakeEvent) || Array.isArray(data['workspace_roots']) || typeof data['cursor_version'] === 'string') {
    return 'cursor';
  }
  if (claudeEventNames.has(snakeEvent) || typeof data['tool_name'] === 'string' || data['tool_input'] !== undefined) {
    return 'claude';
  }
  return 'antigravity';
}

/**
 * Indica se a ferramenta reportada no `PreToolUse` é reconhecidamente somente-leitura
 * (usado por IDEs sem matcher de ferramenta, como Cursor, mantendo fail-closed para o resto).
 * @param {unknown} toolName
 * @returns {boolean}
 */
export function isReadOnlyHookTool(toolName) {
  if (typeof toolName !== 'string') return false;
  return readOnlyToolNames.has(toolName.trim().toLowerCase());
}

/**
 * @param {Record<string, unknown>} data
 * @param {string[]} keys
 */
function hasTruthyFlag(data, keys) {
  return keys.some((key) => Boolean(data[key]));
}

/**
 * @param {Record<string, unknown>} data
 * @param {string[]} keys
 */
function hasPositiveCounter(data, keys) {
  return keys.some((key) => Number(data[key]) > 0);
}

/**
 * Determina se o evento `Stop` deve encerrar sem rodar o gate (evita loop de continuação/reentrância
 * em Antigravity, Claude Code e Cursor, e respeita cancelamento/erro explícito de término).
 * @param {unknown} payload
 * @returns {boolean}
 */
export function shouldSkipStopHook(payload) {
  const data = asRecord(payload);
  if (!data) return false;
  if (hasTruthyFlag(data, ['continuationActive', 'stopHookActive', 'stop_hook_active'])) return true;
  if (hasPositiveCounter(data, ['executionNum', 'loop_count'])) return true;
  const term = data['terminationReason'];
  if (term !== undefined && term !== null && term !== 'NO_TOOL_CALL') return true;
  const status = typeof data['status'] === 'string' ? data['status'].trim() : '';
  return status.length > 0 && status !== 'completed';
}

/**
 * @param {string} dirPath
 */
function stripAgentsDir(dirPath) {
  const resolved = resolve(dirPath);
  return basename(resolved) === '.agents' ? dirname(resolved) : resolved;
}

/**
 * @param {string | null | undefined} filePath
 */
function parentBeforeNodeModules(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) return null;
  const resolved = resolve(filePath);
  const parts = resolved.split(sep);
  const nmIndex = parts.indexOf('node_modules');
  if (nmIndex <= 0) return null;
  const prefix = parts.slice(0, nmIndex).join(sep);
  return prefix.length > 0 ? resolve(prefix) : sep;
}

/**
 * @param {string | null | undefined} entryScriptPath
 */
function parentFromAgentsShim(entryScriptPath) {
  if (typeof entryScriptPath !== 'string' || entryScriptPath.trim().length === 0) return null;
  if (parentBeforeNodeModules(entryScriptPath) !== null) return null;
  const scriptDir = dirname(resolve(entryScriptPath));
  return basename(scriptDir) === '.agents' ? dirname(scriptDir) : null;
}

/**
 * @param {string} parentDir
 * @param {string} childDir
 */
function isSameOrInside(parentDir, childDir) {
  const parent = resolve(parentDir);
  const child = resolve(childDir);
  return child === parent || child.startsWith(`${parent}${sep}`);
}

/**
 * @param {unknown} values
 */
function firstNonEmptyString(values) {
  if (!Array.isArray(values)) return null;
  for (const item of values) {
    if (typeof item === 'string' && item.trim().length > 0) return item.trim();
  }
  return null;
}

/**
 * @param {{
 *   data: Record<string, unknown>,
 *   env: Record<string, string | undefined>,
 *   nmRoot: string | null,
 *   shimRoot: string | null,
 *   cwd: string | undefined,
 *   resolvedPkg: string,
 * }} ctx
 */
function pickPackagedRepoRoot({ data, env, nmRoot, shimRoot, cwd, resolvedPkg }) {
  const hinted = firstStringField(env, ['CLAUDE_PROJECT_DIR', 'CURSOR_PROJECT_DIR'], true)
    ?? firstNonEmptyString(data['workspace_roots']);
  if (hinted) return stripAgentsDir(hinted);
  if (shimRoot) return shimRoot;
  const payloadCwd = firstStringField(data, ['cwd'], true);
  if (payloadCwd) {
    const clean = stripAgentsDir(payloadCwd);
    return nmRoot && isSameOrInside(nmRoot, clean) ? nmRoot : clean;
  }
  if (nmRoot) return nmRoot;
  return typeof cwd === 'string' && cwd.trim().length > 0 ? stripAgentsDir(cwd) : resolvedPkg;
}

/**
 * Resolve o diretório raiz do repositório alvo para execução do hook sem acesso ao filesystem:
 * suporta instalação via `node_modules/@farifran/aegis` (incluindo symlinks), shim `.agents/`,
 * variáveis de ambiente de IDE (`CLAUDE_PROJECT_DIR`, `CURSOR_PROJECT_DIR`, `AEGIS_ROOT`),
 * `workspace_roots` e dogfooding local.
 * @param {{
 *   packageRoot: string,
 *   payload?: unknown,
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 *   entryScriptPath?: string | null,
 * }} options
 * @returns {string}
 */
export function resolveHookRepoRoot({ packageRoot, payload, env = {}, cwd, entryScriptPath = null }) {
  const explicitRoot = firstStringField(env, ['AEGIS_ROOT'], true);
  if (explicitRoot) return resolve(explicitRoot);
  const resolvedPkg = resolve(packageRoot);
  const nmRoot = parentBeforeNodeModules(entryScriptPath) ?? parentBeforeNodeModules(resolvedPkg);
  const rawShim = parentFromAgentsShim(entryScriptPath);
  const shimRoot = rawShim !== null && rawShim !== resolvedPkg ? rawShim : null;
  if (nmRoot === null && shimRoot === null) return resolvedPkg;
  return pickPackagedRepoRoot({
    data: asRecord(payload) ?? {},
    env,
    nmRoot,
    shimRoot,
    cwd,
    resolvedPkg,
  });
}

/**
 * Formata resposta `PreToolUse` conforme o protocolo da IDE:
 * - `antigravity`: protojson estrito (`{ decision: 'allow' }` ou `{ decision: 'deny', reason }`)
 * - `claude`: `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason? } }`
 * - `cursor`: `{ permission: 'allow' }` ou `{ permission: 'deny', user_message, agent_message }`
 * @param {'antigravity' | 'claude' | 'cursor'} dialect
 * @param {{ allowed: boolean, reason?: string | null }} options
 * @returns {Record<string, unknown>}
 */
export function formatPreToolUseResponse(dialect, { allowed, reason = null }) {
  const text = typeof reason === 'string' ? reason : '';
  if (dialect === 'claude') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: allowed ? 'allow' : 'deny',
        ...(!allowed && text ? { permissionDecisionReason: text } : {}),
      },
    };
  }
  if (dialect === 'cursor') {
    return allowed
      ? { permission: 'allow' }
      : { permission: 'deny', user_message: text, agent_message: text };
  }
  return allowed ? { decision: 'allow' } : { decision: 'deny', reason: text };
}

/**
 * Formata resposta `Stop` conforme o protocolo da IDE:
 * - `antigravity`: `{}` (allow) ou `{ decision: 'continue', reason }`
 * - `claude`: `{}` (allow) ou `{ decision: 'block', reason }`
 * - `cursor`: `{}` (allow) ou `{ followup_message: reason }`
 * @param {'antigravity' | 'claude' | 'cursor'} dialect
 * @param {{ reason?: string | null }} [options]
 * @returns {Record<string, unknown>}
 */
export function formatStopResponse(dialect, { reason = null } = {}) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) return {};
  if (dialect === 'claude') return { decision: 'block', reason: text };
  if (dialect === 'cursor') return { followup_message: text };
  return { decision: 'continue', reason: text };
}

/**
 * Formata resposta de injeção de contexto (`UserPromptSubmit` / `PreCompact`) conforme o dialeto:
 * - `antigravity` / `claude`: `{}` se vazio, ou `{ additionalContext, hookSpecificOutput: { hookEventName, additionalContext } }`
 * - `cursor`: `UserPromptSubmit` inclui `{ continue: true }` (e `additionalContext` + `additional_context` se presente);
 *   `PreCompact` retorna `{}` se vazio ou `{ additionalContext, additional_context }`
 * @param {'antigravity' | 'claude' | 'cursor'} dialect
 * @param {'UserPromptSubmit' | 'PreCompact'} eventName
 * @param {string | null | undefined} contextText
 * @returns {Record<string, unknown>}
 */
export function formatContextResponse(dialect, eventName, contextText) {
  const text = typeof contextText === 'string' && contextText.trim().length > 0 ? contextText : null;
  if (dialect === 'cursor') {
    const base = eventName === 'UserPromptSubmit' ? { continue: true } : {};
    return text ? { ...base, additionalContext: text, additional_context: text } : base;
  }
  if (!text) return {};
  return {
    additionalContext: text,
    hookSpecificOutput: {
      hookEventName: eventName,
      additionalContext: text,
    },
  };
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizePositiveInteger(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * @param {unknown} stdout
 * @param {string} fallbackCode
 * @param {string} fallbackHint
 * @returns {{ code: string, reason: string } | null}
 */
function formatFailedStepsSummary(stdout, fallbackCode, fallbackHint) {
  try {
    const parsed = JSON.parse(String(stdout || ''));
    const failedSteps = Array.isArray(parsed?.results) ? parsed.results.filter((r) => !r.ok) : [];
    if (failedSteps.length === 0) return null;
    const code = String(failedSteps.map((r) => r.code).find(Boolean) ?? fallbackCode);
    const fixHint = String(failedSteps.map((r) => r.fixHint).find(Boolean) ?? fallbackHint);
    const summaryText = failedSteps
      .map((r) => {
        const details = Array.isArray(r.details) && r.details.length > 0 ? ` (${r.details.slice(0, 3).join(' | ')})` : '';
        return `${r.name}: ${r.summary}${details}`;
      })
      .join('; ');
    return { code, reason: `[AEGIS][CHECK] FAIL [${code}] — ${summaryText} | Ação: ${fixHint}` };
  } catch {
    return null;
  }
}

/**
 * @param {unknown} err
 * @param {number} timeoutMs
 * @returns {{ ok: false, code: string, reason: string }}
 */
function extractStopCheckFailure(err, timeoutMs) {
  const errObj = asRecord(err);
  const timedOut = errObj?.['code'] === 'ETIMEDOUT' || errObj?.['killed'] === true;
  const fixHint = `Rode ${aegisCommand} check, corrija as falhas reportadas e tente concluir novamente.`;
  if (timedOut) {
    const timeoutLabel = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
    return {
      ok: false,
      code: 'CHECK_TIMEOUT',
      reason: `[AEGIS][CHECK] FAIL [CHECK_TIMEOUT] — Timeout ao executar ${aegisCommand} check (${timeoutLabel}). | Ação: ${fixHint}`,
    };
  }
  const parsed = formatFailedStepsSummary(errObj?.['stdout'], 'CHECK_FAILED', fixHint);
  if (parsed) return { ok: false, code: parsed.code, reason: parsed.reason };
  const rawReason = String(errObj?.['stderr'] || errObj?.['message'] || `Falha em ${aegisCommand} check`).trim();
  return { ok: false, code: 'CHECK_FAILED', reason: `[AEGIS][CHECK] FAIL [CHECK_FAILED] — ${rawReason} | Ação: ${fixHint}` };
}

/**
 * Executa o gate `aegis check --json` a partir do hook `Stop` com ambiente sanitizado,
 * timeout e `maxBuffer` explícitos e diagnóstico estruturado (`CHECK_TIMEOUT` / `CHECK_FAILED`).
 * @param {{
 *   repositoryRoot: string,
 *   cliPath: string,
 *   sourceRoots?: string[],
 *   timeoutMs?: number,
 *   maxBuffer?: number,
 * }} options
 * @returns {{ ok: boolean, code: string | null, reason: string | null }}
 */
export function runStopCheck({
  repositoryRoot,
  cliPath,
  sourceRoots = [],
  timeoutMs = stopCheckTimeoutMs,
  maxBuffer = stopCheckMaxBufferBytes,
}) {
  const effectiveTimeoutMs = normalizePositiveInteger(timeoutMs, stopCheckTimeoutMs);
  const effectiveMaxBuffer = normalizePositiveInteger(maxBuffer, stopCheckMaxBufferBytes);
  const srcDirs = Array.isArray(sourceRoots) ? sourceRoots.join(',') : '';
  try {
    execFileSync(process.execPath, [cliPath, 'check', '--json'], {
      cwd: repositoryRoot,
      env: buildSanitizedEnv({ AEGIS_ROOT: repositoryRoot, AEGIS_SRC_DIRS: srcDirs }),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: effectiveTimeoutMs,
      maxBuffer: effectiveMaxBuffer,
    });
    return { ok: true, code: null, reason: null };
  } catch (err) {
    return extractStopCheckFailure(err, effectiveTimeoutMs);
  }
}
