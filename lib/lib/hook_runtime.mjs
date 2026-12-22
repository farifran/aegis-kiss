import { execFileSync } from 'node:child_process';
import { basename, dirname, resolve, sep } from 'node:path';
import process from 'node:process';
import { computeContractSemanticDigest } from './contract_json.mjs';
import {
  authorizedPathsFromData,
  evaluateEffectiveContractRisk,
  independentReviewError,
  scenarioIdsFromData,
  readReviewStamp,
  readSafeContract,
  validateContractStamp,
} from './contract_verifier.mjs';
import { aegisCommand } from './command_name.mjs';
import { validateDiffReviewStamp } from './diff_review.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { loadProjectConfig } from './workspace_observer.mjs';

export const stopCheckTimeoutMs = 720_000;
export const stopHookTimeoutSeconds = 900;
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
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status !== 'OK' || !contractRead.data) return null;
  const stampCheck = validateContractStamp({
    repositoryRoot,
    contractPath,
    stampPath: contractVerifiedPath,
  });
  if (!stampCheck.ok) return null;
  const authorized = Array.isArray(stampCheck.stamp?.authorizedPaths)
    ? stampCheck.stamp.authorizedPaths
    : authorizedPathsFromData(contractRead.data).authorizedPaths;
  const scenarios = scenarioIdsFromData(contractRead.data);
  const { risk } = evaluateEffectiveContractRisk({
    data: contractRead.data,
    authorizedPaths: authorized,
    repositoryRoot,
  });
  const effectiveRisk = stampCheck.risk === 'high' || risk === 'high' ? 'high' : risk;
  const digestShort = computeContractSemanticDigest(contractRead.data).slice(0, 12);
  return [
    `[AEGIS][PRECOMPACT] Contrato selado ativo (digest ${digestShort}, risco: ${effectiveRisk ?? 'normal'}).`,
    `Arquivos autorizados (${authorized.length}): ${authorized.join(', ') || '(nenhum)'}.`,
    `Cenários obrigatórios (${scenarios.length}): ${scenarios.join(', ') || '(nenhum)'}.`,
    `Preserve a fronteira do contrato e feche com \`${aegisCommand} check && ${aegisCommand} verify-staged\`.`,
  ].join('\n');
}

/**
 * Validação S4.1 pré-selo desacoplada de regex de transcript/IDE:
 * contratos de risco alto exigem carimbo válido em `.harness/runtime/contract-review.json`
 * casando com o digest atual do `contract.json` e com `independentReviewError` limpo.
 * @param {{ repositoryRoot: string, contractPath: string, reviewStampPath: string }} options
 * @returns {{ ok: boolean, code: string | null, reason: string | null, fixHint: string | null }}
 */
export function evaluatePreSealReviewGate({ repositoryRoot, contractPath, reviewStampPath }) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return { ok: true, code: null, reason: null, fixHint: null };
  }
  if (contractRead.status !== 'OK' || !contractRead.data) {
    const fixHint = 'Submeta um decision.json compacto pela ação projetada de observe via act; contract.md é só render somente leitura.';
    return {
      ok: false,
      code: contractRead.status === 'MD_ONLY' ? 'CONTRACT_MD_ONLY' : 'CONTRACT_INVALID',
      reason: 'Contrato inválido ou contract.md sem contract.json; nenhum selo pode ser pedido sobre ele.',
      fixHint,
    };
  }
  const { risk, error } = evaluateEffectiveContractRisk({
    data: contractRead.data,
    repositoryRoot,
  });
  if (risk !== 'high' && !error) {
    return { ok: true, code: null, reason: null, fixHint: null };
  }
  const currentDigest = computeContractSemanticDigest(contractRead.data);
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
 * Validação S4.2 pós-check desacoplada de regex de transcript/IDE:
 * contratos de risco alto exigem atestado CLI válido em `.harness/runtime/diff-review.json`
 * vinculado ao `treeSha` fresco do último `check` e ao `contractSemanticDigest` atual.
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   contractVerifiedPath?: string | null,
 *   lastCheckPath?: string | null,
 *   diffReviewStampPath?: string | null,
 *   effectiveRisk?: 'normal' | 'high' | null,
 * }} options
 * @returns {{ ok: boolean, code: string | null, reason: string | null, fixHint: string | null }}
 */
export function evaluatePostCheckDiffReviewGate({
  repositoryRoot,
  contractPath,
  contractVerifiedPath = null,
  lastCheckPath = null,
  diffReviewStampPath = null,
  effectiveRisk = null,
}) {
  const res = validateDiffReviewStamp({
    repositoryRoot,
    contractPath,
    contractVerifiedPath,
    lastCheckPath,
    stampPath: diffReviewStampPath,
    effectiveRisk,
  });
  if (res.ok) return { ok: true, code: null, reason: null, fixHint: null };
  const fallbackHint = res.required
    ? `Registre a revisão S4.2 com ${aegisCommand} record-review --stage S4.2 PASS --reviewer <id> --review-digest <sha256>.`
    : `Re-registre com ${aegisCommand} record-review --stage S4.2 PASS (ou remova .harness/runtime/diff-review.json residual em risco normal).`;
  return {
    ok: false,
    code: res.code ?? 'DIFF_REVIEW_REQUIRED',
    reason: res.reason ?? 'Auditoria S4.2 do diff obrigatória para contrato de risco alto.',
    fixHint: res.fixHint ?? fallbackHint,
  };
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

const maxShellSafetyInputChars = 32_768;

export const SHELL_SAFETY_LIMITATION = 'Defesa em profundidade para comandos shell comuns; não substitui sandbox do SO (regex de shell pode ser contornada por scripts auxiliares ou codificação). O núcleo continua sendo guard-path, check e revisão/CI.';

export const SHELL_SAFETY_DEFAULT_RULE_IDS = Object.freeze([
  'SENSITIVE_SECRET_READ',
  'REMOTE_EXEC_PIPE',
  'DESTRUCTIVE_RM',
  'DESTRUCTIVE_GIT_FORCE_PUSH',
  'PRIVILEGE_ESCALATION',
  'ENCODED_SHELL_EXEC',
]);

const stampFilePattern = /(?:^|[\s/"'=])(?:\.harness\/runtime\/)?(?:contract-verified|last-check)\.json(?=$|[\s"'`;&|)])/iu;
const stampRedirectPattern = /(?:>>?|1>|&>)\s*["']?[^\s"'`;&|]*(?:contract-verified|last-check)\.json(?=$|[\s"'`;&|)])/iu;
const stampWriteVerbPattern = /\b(?:tee|cp|mv|touch|ln|install|dd|truncate|rm|chmod|writeFile|writeFileSync)\b/iu;
const aegisVerifySegmentPattern = /^(?:\.?\/)?(?:[A-Za-z0-9_.-]+\/)*(?:aegis|aegis_cli\.mjs)\s+verify-contract(?:\s|$)/iu;
const dryRunFlagPattern = /(?:^|\s)--dry-run(?:\s|$)/iu;

const secretReadVerbPattern = /\b(?:cat|head|tail|less|more|sed|awk|grep|rg|base64|xxd|od|strings|pbcopy|xclip|xsel|curl|wget|nc|scp|rsync)\b/iu;
const sensitiveFileSecretPattern = /(?:~|\$HOME|\/home\/[^/\s]+|\/Users\/[^/\s]+)\/\.ssh\/(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|config|authorized_keys)\b|\/etc\/shadow\b|(?:~|\$HOME|\/home\/[^/\s]+|\/Users\/[^/\s]+)\/\.aws\/credentials\b/iu;
const envFileTokenPattern = /(^|[\s<"'=/])((?:\.\/)?(?:[A-Za-z0-9_.-]+\/)*\.env(?:\.[A-Za-z0-9_-]+)?)(?=$|[\s"'`;&|)])/giu;
const safeEnvExampleSuffixPattern = /\.(?:example|sample|template|dist)$/iu;
const remoteExecPipePattern = /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash)\b/iu;
const encodedShellExecPattern = /\bbase64\b[^|;\n]*(?:\s(?:-d|-D|--decode)\b)[^|;\n]*\|\s*(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash)\b/iu;
const privilegeEscalationPattern = /^(?:sudo|doas)\b|^su\s+(?:-|root\b)/iu;
const gitForcePushFlagPattern = /(?:^|\s)(?:--force|-f)(?=$|\s)/u;
const destructiveRmTargets = new Set([
  '/', '/*', '~', '~/', '~/*', '$HOME', '${HOME}', '$HOME/', '${HOME}/', '.', './', '..', '../', '*',
]);

function shellAllowResult() {
  return {
    allowed: true,
    code: null,
    ruleId: null,
    reason: null,
    fixHint: null,
    limitation: SHELL_SAFETY_LIMITATION,
  };
}

function shellDenyResult(code, ruleId, reason, fixHint) {
  return {
    allowed: false,
    code,
    ruleId,
    reason,
    fixHint,
    limitation: SHELL_SAFETY_LIMITATION,
  };
}

const leadingVarAssignPattern = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/u;
const leadingEnvCmdPattern = /^(?:\/(?:usr\/)?bin\/)?env\s+/u;
const leadingEnvOptionPattern = /^(?:(?:-[i0v]+|--ignore-environment|--null)|(?:-u\s+[A-Za-z_][A-Za-z0-9_]*|--unset=[A-Za-z_][A-Za-z0-9_]*)|--)\s+/u;
const leadingRunnerPattern = /^(?:(?:\/(?:usr\/)?bin\/)?(?:node|bash|sh))\s+(?!-[^\s]*c)/u;

function stripLeadingEnvOptions(rest) {
  let cur = rest;
  for (let i = 0; i < 32 && cur.length > 0; i += 1) {
    const optMatch = cur.match(leadingEnvOptionPattern) ?? cur.match(leadingVarAssignPattern);
    if (!optMatch) break;
    cur = cur.slice(optMatch[0].length);
  }
  return cur;
}

function stripLeadingEnvAndNode(segment) {
  let rest = segment.trim();
  for (let i = 0; i < 32 && rest.length > 0; i += 1) {
    const varMatch = rest.match(leadingVarAssignPattern);
    if (varMatch) { rest = rest.slice(varMatch[0].length); continue; }
    const envMatch = rest.match(leadingEnvCmdPattern);
    if (envMatch) { rest = stripLeadingEnvOptions(rest.slice(envMatch[0].length)); continue; }
    const runnerMatch = rest.match(leadingRunnerPattern);
    if (runnerMatch) { rest = rest.slice(runnerMatch[0].length); continue; }
    break;
  }
  return rest;
}

function splitCommandSegments(command) {
  return command.split(/(?:&&|\|\||;|\n)/u).map((s) => s.trim()).filter(Boolean);
}

function checkHarnessShellInvariants(command) {
  for (const segment of splitCommandSegments(command)) {
    const cleaned = stripLeadingEnvAndNode(segment);
    if (aegisVerifySegmentPattern.test(cleaned) && !dryRunFlagPattern.test(cleaned)) {
      return shellDenyResult(
        'HUMAN_SEAL_REQUIRED',
        'HUMAN_SEAL_REQUIRED',
        'Aprovação humana obrigatória: selo do contrato é exclusivo do humano no terminal; agente só pode rodar verify-contract com --dry-run.',
        `Siga a ação projetada por \`${aegisCommand} observe\` via act e peça ao humano para selar no terminal.`,
      );
    }
    if (stampRedirectPattern.test(segment) || (stampFilePattern.test(segment) && stampWriteVerbPattern.test(segment))) {
      return shellDenyResult(
        'STAMP_WRITE_FORBIDDEN',
        'STAMP_WRITE_FORBIDDEN',
        'Escrita direta em carimbos do harness (contract-verified.json ou last-check.json) é proibida via shell.',
        `Deixe os comandos oficiais (\`${aegisCommand} verify-contract\` / \`${aegisCommand} check\`) gerenciarem os carimbos.`,
      );
    }
  }
  return null;
}

function hasSensitiveEnvRead(segment) {
  const matches = segment.matchAll(envFileTokenPattern);
  for (const match of matches) {
    const token = match[2] ?? '';
    if (!token || safeEnvExampleSuffixPattern.test(token)) continue;
    const matchIndex = match.index ?? 0;
    const prefix = segment.slice(Math.max(0, matchIndex - 3), matchIndex);
    if (/>\s*$/u.test(prefix)) continue;
    return true;
  }
  return false;
}

function matchesSensitiveSecretRead(command) {
  for (const segment of splitCommandSegments(command)) {
    const hasReadOp = secretReadVerbPattern.test(segment) || /<\s*[^\s<]/u.test(segment);
    if (!hasReadOp) continue;
    if (sensitiveFileSecretPattern.test(segment) || hasSensitiveEnvRead(segment)) return true;
  }
  return false;
}

function applyRmFlagToken(tok, flags) {
  if (tok === '--recursive') { flags.recursive = true; return; }
  if (tok === '--force') { flags.force = true; return; }
  if (tok.startsWith('--')) return;
  if (/[rR]/u.test(tok)) flags.recursive = true;
  if (/f/u.test(tok)) flags.force = true;
}

function parseRmFlagsAndTargets(tokens) {
  const flags = { recursive: false, force: false };
  let afterDoubleDash = false;
  const targets = [];
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^['"]|['"]$/gu, '');
    if (!afterDoubleDash && tok === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
      applyRmFlagToken(tok, flags);
      continue;
    }
    if (tok) targets.push(tok);
  }
  return { recursive: flags.recursive, force: flags.force, targets };
}

function matchesDestructiveRm(command) {
  for (const segment of splitCommandSegments(command)) {
    const cleaned = stripLeadingEnvAndNode(segment).replace(/^(?:sudo|doas)\s+/iu, '');
    if (!/^(?:\/bin\/)?rm\s+/u.test(cleaned)) continue;
    const tokens = cleaned.split(/\s+/u).slice(1);
    const { recursive, force, targets } = parseRmFlagsAndTargets(tokens);
    if (recursive && force && targets.some((t) => destructiveRmTargets.has(t))) return true;
  }
  return false;
}

function matchesDestructiveGitForcePush(command) {
  for (const segment of splitCommandSegments(command)) {
    if (/\bgit\b/u.test(segment) && /\bpush\b/u.test(segment) && gitForcePushFlagPattern.test(segment)) {
      return true;
    }
  }
  return false;
}

function matchesPrivilegeEscalation(command) {
  for (const part of command.split(/(?:&&|\|\||;|\||\n)/u)) {
    const cleaned = stripLeadingEnvAndNode(part);
    if (privilegeEscalationPattern.test(cleaned)) return true;
  }
  return false;
}

const defaultShellSafetyRules = [
  {
    id: 'SENSITIVE_SECRET_READ',
    test: matchesSensitiveSecretRead,
    reason: 'Leitura ou exfiltração de credenciais/segredos locais (.env, ~/.ssh, ~/.aws/credentials, /etc/shadow) bloqueada.',
    fixHint: 'Evite ler segredos locais via shell; use variáveis de ambiente injetadas ou arquivos .env.example.',
  },
  {
    id: 'REMOTE_EXEC_PIPE',
    test: (cmd) => remoteExecPipePattern.test(cmd),
    reason: 'Execução direta de script remoto via pipe (curl/wget | sh/bash) bloqueada.',
    fixHint: 'Baixe, inspecione o conteúdo e valide checksum antes de executar manualmente.',
  },
  {
    id: 'DESTRUCTIVE_RM',
    test: matchesDestructiveRm,
    reason: 'Remoção recursiva forçada (rm -rf) sobre raiz, home, diretório atual/pai ou curinga amplo bloqueada.',
    fixHint: 'Restrinja o alvo do rm a um subdiretório específico (ex.: dist ou diretório temporário).',
  },
  {
    id: 'DESTRUCTIVE_GIT_FORCE_PUSH',
    test: matchesDestructiveGitForcePush,
    reason: 'git push com --force ou -f bloqueado por risco de sobrescrever histórico remoto.',
    fixHint: 'Use `git push --force-with-lease` quando precisar reescrever branch de trabalho com segurança.',
  },
  {
    id: 'PRIVILEGE_ESCALATION',
    test: matchesPrivilegeEscalation,
    reason: 'Escalação de privilégio (sudo/doas/su root) bloqueada em comandos shell do agente.',
    fixHint: 'Execute tarefas administrativas diretamente no terminal humano fora da sessão do agente.',
  },
  {
    id: 'ENCODED_SHELL_EXEC',
    test: (cmd) => encodedShellExecPattern.test(cmd),
    reason: 'Execução de payload decodificado via base64 em pipe para shell bloqueada.',
    fixHint: 'Execute comandos explícitos e legíveis sem decodificação opaca em pipe para shell.',
  },
];

function evaluateExtraShellDenyPatterns(command, extraDenyPatterns) {
  if (!Array.isArray(extraDenyPatterns)) return null;
  for (const entry of extraDenyPatterns) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.pattern !== 'string') continue;
    try {
      if (new RegExp(entry.pattern, 'iu').test(command)) {
        return shellDenyResult(
          'SHELL_SAFETY_DENIED',
          entry.id,
          entry.reason ?? `Comando bloqueado pela regra customizada ${entry.id}.`,
          `Remova o padrão bloqueado por ${entry.id} ou ajuste shellSafety.extraDenyPatterns em .harness/config/project.json.`,
        );
      }
    } catch {
      continue;
    }
  }
  return null;
}

function resolveEffectiveShellConfig(repositoryRoot, config) {
  if (config !== undefined) return config;
  return repositoryRoot ? loadProjectConfig(repositoryRoot).shellSafety : null;
}

function matchDefaultShellRules(bounded, allowSet) {
  for (const rule of defaultShellSafetyRules) {
    if (allowSet.has(rule.id)) continue;
    if (rule.test(bounded)) {
      return shellDenyResult('SHELL_SAFETY_DENIED', rule.id, rule.reason, rule.fixHint);
    }
  }
  return null;
}

function evaluateConfiguredShellRules(bounded, cfg) {
  if (cfg?.enabled === false) return shellAllowResult();
  const allowSet = new Set(Array.isArray(cfg?.allowRules) ? cfg.allowRules : []);
  return matchDefaultShellRules(bounded, allowSet)
    ?? evaluateExtraShellDenyPatterns(bounded, cfg?.extraDenyPatterns)
    ?? shellAllowResult();
}

/**
 * Avalia um comando shell em `PreToolUse` (defesa em profundidade determinística):
 * 1) Invariantes do harness (`HUMAN_SEAL_REQUIRED`, `STAMP_WRITE_FORBIDDEN`) não desabilitáveis;
 * 2) Regras padrão configuráveis (`allowRules`, `enabled: false`) e `extraDenyPatterns`.
 * @param {string} command
 * @param {{
 *   repositoryRoot?: string | null,
 *   config?: { enabled?: boolean, allowRules?: string[], extraDenyPatterns?: Array<{ id: string, pattern: string, reason?: string | null }> } | null,
 * }} [options]
 */
export function evaluateShellSafety(command, options = {}) {
  const bounded = typeof command === 'string' ? command.slice(0, maxShellSafetyInputChars).trim() : '';
  if (!bounded) return shellAllowResult();

  const invariantBlock = checkHarnessShellInvariants(bounded);
  if (invariantBlock) return invariantBlock;

  const cfg = resolveEffectiveShellConfig(options.repositoryRoot ?? null, options.config);
  return evaluateConfiguredShellRules(bounded, cfg);
}
