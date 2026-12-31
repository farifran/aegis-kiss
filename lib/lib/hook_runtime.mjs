import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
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
  ['preinvocation', 'PreInvocation'],
  ['userpromptsubmit', 'UserPromptSubmit'],
  ['beforesubmitprompt', 'UserPromptSubmit'],
  ['stop', 'Stop'],
  ['precompact', 'PreCompact'],
]);

const shellToolNames = new Set(['run_command', 'bash', 'shell', 'terminal']);
// Nomes normalizados sem `_`/`-` e em minúsculas (Read, read_file e read-file
// são a mesma classe somente-leitura para o anti-bypass).
const readOnlyToolNames = new Set([
  'read',
  'readfile',
  'view',
  'viewfile',
  'openfile',
  'grep',
  'grepsearch',
  'search',
  'searchfiles',
  'codesearch',
  'semanticsearch',
  'glob',
  'findfiles',
  'findbyname',
  'ls',
  'listdir',
  'listfiles',
  'notebookread',
  'websearch',
  'webfetch',
]);

function normalizeHookToolName(toolName) {
  return typeof toolName === 'string' ? toolName.trim().toLowerCase().replaceAll(/[_-]/gu, '') : '';
}

const cursorEventNames = new Set(['preToolUse', 'beforeSubmitPrompt', 'stop', 'preCompact']);
const claudeEventNames = new Set(['PreToolUse', 'UserPromptSubmit', 'Stop', 'PreCompact']);

/**
 * Normaliza o nome de evento de hook vindo de Antigravity, Claude Code ou Cursor
 * para o conjunto canônico do Aegis (`PreToolUse`, `PreInvocation`, `UserPromptSubmit`, `Stop`, `PreCompact`).
 * @param {unknown} rawName
 * @returns {'PreToolUse' | 'PreInvocation' | 'UserPromptSubmit' | 'Stop' | 'PreCompact' | null}
 */
export function normalizeHookEventName(rawName) {
  if (typeof rawName !== 'string') return null;
  const key = rawName.trim().toLowerCase();
  return /** @type {'PreToolUse' | 'PreInvocation' | 'UserPromptSubmit' | 'Stop' | 'PreCompact' | null} */ (eventNameAliases.get(key) ?? null);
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

const hookTargetArgKeys = new Set([
  'path', 'paths', 'filepath', 'filepaths', 'targetfile', 'targetpath', 'absolutepath',
  'directory', 'dir', 'searchpath', 'pattern', 'glob', 'query', 'url', 'uri', 'cwd',
  'includer', 'include', 'filename', 'file',
]);

function collectPatchFileHeaders(patchText, out) {
  // apply_patch: só os cabeçalhos de arquivo são alvos, não o conteúdo.
  for (const match of patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)) {
    if (match[1]?.trim()) out.push(match[1].trim());
  }
}

function collectHookTargetStrings(value, depth, out) {
  if (depth > 4 || out.length >= 64) return;
  if (typeof value === 'string') {
    if (value.trim()) out.push(value.trim());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectHookTargetStrings(item, depth + 1, out);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  for (const [key, entry] of Object.entries(record)) {
    const normalizedKey = key.toLowerCase().replaceAll(/[_-]/gu, '');
    if (normalizedKey === 'patchtext' && typeof entry === 'string') collectPatchFileHeaders(entry, out);
    else if (hookTargetArgKeys.has(normalizedKey)) collectHookTargetStrings(entry, depth + 1, out);
  }
}

/**
 * Coleta todas as referências caminho/padrão/URL dos argumentos da ferramenta
 * (leitura, busca, glob, web) para o anti-bypass — `extractHookToolInfo` só
 * expõe um `targetPath`, insuficiente para Grep/Glob/WebFetch. Limitado em
 * profundidade/quantidade; valores não-caminho são ignorados pelo avaliador.
 * @param {unknown} payload
 * @returns {string[]}
 */
export function extractHookTargetPaths(payload) {
  const data = asRecord(payload) ?? {};
  const toolCall = asRecord(data['toolCall']);
  const argObj = asRecord(toolCall?.['args'])
    ?? asRecord(data['tool_input'])
    ?? asRecord(data['toolInput'])
    ?? data;
  /** @type {string[]} */
  const out = [];
  collectHookTargetStrings(argObj, 0, out);
  return [...new Set(out)];
}

/**
 * Extrai o texto do prompt do usuário em payloads `PreInvocation` / `UserPromptSubmit` / `beforeSubmitPrompt`.
 * @param {unknown} payload
 * @returns {string | null}
 */
export function extractHookPromptText(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const data = /** @type {Record<string, unknown>} */ (payload);
  for (const key of ['lastUserInput', 'prompt', 'user_prompt', 'text', 'message', 'content']) {
    if (typeof data[key] === 'string' && data[key].trim().length > 0) {
      return data[key];
    }
  }
  return null;
}

/**
 * Determina se o evento `PreInvocation` do Antigravity deve injetar brief/envelope:
 * fail-closed — libera somente na primeira chamada ao modelo do turno (`invocationNum === 0`).
 * @param {unknown} payload
 * @returns {boolean}
 */
export function shouldInjectPreInvocation(payload) {
  const data = asRecord(payload);
  return data !== null && Object.is(data['invocationNum'], 0);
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
    const fixHint = 'Submeta um decision.json pela ação projetada de observe via act; contract.md é só render somente leitura.';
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
  if (!stamp || stamp.contractSemanticDigest !== currentDigest) {
    const fixHint = `Execute revisão independente do contrato e registre o carimbo com ${aegisCommand} record-review PASS --reviewer <id> --review-digest <sha256> antes de pedir o selo humano.`;
    return {
      ok: false,
      code: 'INDEPENDENT_REVIEW_REQUIRED',
      reason: 'Contrato de risco alto pré-selo sem carimbo válido em .harness/runtime/contract-review.json para o digest atual.',
      fixHint,
    };
  }
  if (stamp.verdict === 'FAIL') {
    return { ok: false, code: 'INDEPENDENT_REVIEW_FAILED', reason: 'Revisão S4.1 registrou FAIL: corrija o contrato e reaudite; FAIL nunca atesta PASS.', fixHint: 'Corrija o contrato, reaudite e registre PASS com reviewer/digest.' };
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
  return readOnlyToolNames.has(normalizeHookToolName(toolName));
}

const editToolNames = new Set([
  'edit',
  'editfile',
  'write',
  'writefile',
  'writetofile',
  'multiedit',
  'replacefilecontent',
  'multireplacefilecontent',
  'notebookedit',
  'applypatch',
  'createfile',
]);

/**
 * Indica ferramenta de edição conhecida (o anti-bypass nega internos/governança
 * também nela; o restante continua sob `guard-path`).
 * @param {unknown} toolName
 * @returns {boolean}
 */
export function isEditHookTool(toolName) {
  return editToolNames.has(normalizeHookToolName(toolName));
}

/**
 * Ferramentas oficiais do canal caixa-preta (MCP observe/act): nunca são
 * leitura de internos, mesmo quando o hook da IDE intercepta toda ferramenta.
 * @param {unknown} toolName
 * @returns {boolean}
 */
export function isOfficialAegisHookTool(toolName) {
  const name = normalizeHookToolName(toolName);
  return name === 'aegisobserve' || name === 'aegisact'
    || name.endsWith('aegisobserve') || name.endsWith('aegisact');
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

function formatClaudePreToolUseResponse(allowed, text, defer) {
  if (allowed && defer) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: allowed ? 'allow' : 'deny',
      ...(!allowed && text ? { permissionDecisionReason: text } : {}),
    },
  };
}

/**
 * Formata resposta `PreToolUse` conforme o protocolo da IDE:
 * - `antigravity`: protojson estrito (`{ decision: 'allow' }` ou `{ decision: 'deny', reason }`)
 * - `claude`: `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason? } }`
 * - `cursor`: `{ permission: 'allow' }` ou `{ permission: 'deny', user_message, agent_message }`
 * `defer` (leitura fora dos internos do Aegis): no Claude devolve `{}` para
 * não auto-aprovar leitura que a permissão nativa da IDE ainda deve julgar
 * (ex.: `.env`); nos demais dialetos mantém o `allow` explícito histórico.
 * @param {'antigravity' | 'claude' | 'cursor'} dialect
 * @param {{ allowed: boolean, reason?: string | null, defer?: boolean }} options
 * @returns {Record<string, unknown>}
 */
export function formatPreToolUseResponse(dialect, { allowed, reason = null, defer = false }) {
  const text = typeof reason === 'string' ? reason : '';
  if (dialect === 'claude') return formatClaudePreToolUseResponse(allowed, text, defer);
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
 * Formata resposta de injeção de contexto (`PreInvocation` / `UserPromptSubmit` / `PreCompact`) conforme o dialeto:
 * - `antigravity`: `{}` se vazio, ou protojson estrito `{ injectSteps: [{ systemMessage: { systemMessage } }] }`
 * - `claude`: `{}` se vazio; `UserPromptSubmit` emite apenas `{ hookSpecificOutput: { hookEventName, additionalContext } }`;
 *   `PreCompact` emite `{ systemMessage }` (sem `hookSpecificOutput.additionalContext`, rejeitado pelo schema)
 * - `cursor`: `UserPromptSubmit` (`beforeSubmitPrompt`) retorna `{ continue: true }` e `PreCompact` retorna `{}` (sem payload morto)
 * @param {'antigravity' | 'claude' | 'cursor'} dialect
 * @param {'PreInvocation' | 'UserPromptSubmit' | 'PreCompact'} eventName
 * @param {string | null | undefined} contextText
 * @returns {Record<string, unknown>}
 */
export function formatContextResponse(dialect, eventName, contextText) {
  if (dialect === 'cursor') {
    return eventName === 'UserPromptSubmit' ? { continue: true } : {};
  }
  const text = typeof contextText === 'string' && contextText.trim().length > 0 ? contextText : null;
  if (!text) return {};
  if (dialect === 'antigravity') {
    return {
      injectSteps: [{ systemMessage: { systemMessage: text } }],
    };
  }
  if (eventName === 'PreCompact') {
    return { systemMessage: text };
  }
  return {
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

// IDs derivados das regras (fonte única): adicionar regra atualiza a lista.
export const SHELL_SAFETY_DEFAULT_RULE_IDS = Object.freeze(defaultShellSafetyRules.map((rule) => rule.id));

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

// --- Fase 4 anti-bypass: caixa-preta também na leitura ---
// No repo consumidor (sem `selfDev: true` declarado em
// .harness/config/project.json) o hook/plugin nega ao modelo ler internos do
// Aegis — pacote instalado, harness vendorizado, shims de adaptador — via
// ferramenta de leitura/busca/web ou shell, e nega editar/escrever nesses
// internos e nos arquivos de governança que ligam o hook (senão declarar
// selfDev ou remover o matcher seria o bypass). Executar o canal oficial
// (aegis/npx @farifran/aegis/bin, MCP observe/act) continua permitido:
// executar não é ler. `selfDev: true` é a exceção declarada de quem
// desenvolve o próprio Aegis; config inválida propaga erro (fail-closed no
// chamador), nunca vira exceção silenciosa.
export const ANTI_BYPASS_LIMITATION = 'Hook anti-bypass é defesa em profundidade no PreToolUse/plugin da IDE, não cofre nem sandbox: IDE sem hook carregado, busca sem caminho declarado (depende do ignore da IDE), ofuscação/codificação de caminho, symlink de shell pré-existente e processo fora da sessão do modelo não são contidos por ele. Contenção forte exige sandbox do SO/permissões de filesystem; o gate continua sendo guard-path, check e revisão/CI.';

const aegisInternalsMarkerPattern = /(?:node_modules\/@farifran(?:\/|$|[\s"'`])|@farifran\/aegis\/|farifran\/aegis(?:-kiss)?(?:\/|$|[\s"'`]))/iu;
const aegisAdapterShimPaths = new Set([
  '.agents/aegis_hook.mjs',
  '.opencode/plugins/aegis-brief.js',
  '.opencode/plugins/aegis-brief.mjs',
]);
const aegisVendoredInternalPaths = [
  'lib/aegis_cli.mjs',
  'lib/lib/',
  'bin/aegis.mjs',
  'bin/aegis_mcp.mjs',
  ...aegisAdapterShimPaths,
];

/** Arquivos que ligam/configuram a governança: editar é bypass, ler config não. */
const AEGIS_GOVERNANCE_PATHS = Object.freeze([
  '.harness/config/project.json',
  '.agents/hooks.json',
  '.agents/aegis_hook.mjs',
  '.claude/settings.json',
  '.cursor/hooks.json',
  '.opencode/plugins/aegis-brief.js',
  '.opencode/plugins/aegis-brief.mjs',
]);

/**
 * @param {unknown} relPath
 * @returns {boolean}
 */
function isAegisGovernancePath(relPath) {
  if (typeof relPath !== 'string') return false;
  const normalized = relPath.trim().replaceAll('\\', '/').replace(/^\.\//u, '');
  return AEGIS_GOVERNANCE_PATHS.includes(normalized);
}

function normalizeReference(value) {
  let text = String(value ?? '').trim().replaceAll('\\', '/');
  try {
    text = decodeURIComponent(text);
  } catch {
    // Referência malformada continua comparável na forma literal.
  }
  return text.replace(/^["'`]+|["'`,;:]+$/gu, '');
}

function isSameOrInsidePath(parentDir, childPath) {
  const fold = (p) => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p);
  const parent = fold(resolve(parentDir));
  const child = fold(resolve(childPath));
  return child === parent || child.startsWith(`${parent}${sep}`);
}

function nearestRealPath(absPath) {
  const missing = [];
  let current = resolve(absPath);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(current.slice(parent.endsWith(sep) ? parent.length : parent.length + 1));
    current = parent;
  }
  const base = existsSync(current) ? realpathSync(current) : current;
  return missing.length > 0 ? resolve(base, ...missing) : base;
}

function repoRelativeOrNull(repositoryRoot, absPath) {
  const rel = relative(resolve(repositoryRoot), resolve(absPath)).replaceAll(sep, '/');
  return rel === '' || rel.startsWith('../') || rel === '..' ? null : rel;
}

/**
 * @typedef {{ repositoryRoot: string, packageRoot: string | null, vendored: boolean }} AntiBypassContext
 */

function relIsAegisInternals(rel, ctx) {
  if (rel === null) return false;
  if (rel === 'node_modules' || /^node_modules\/(?:\*\*|\*)(?:\/|$)/u.test(rel)) return true;
  if (aegisAdapterShimPaths.has(rel)) return true;
  return ctx.vendored
    && aegisVendoredInternalPaths.some((p) => rel === p || (p.endsWith('/') && rel.startsWith(p)));
}

function absIsInsidePackage(abs, ctx) {
  return ctx.packageRoot !== null
    && resolve(ctx.packageRoot) !== resolve(ctx.repositoryRoot)
    && isSameOrInsidePath(ctx.packageRoot, abs);
}

function realAbsIsAegisInternals(abs, ctx) {
  const realAbs = nearestRealPath(abs);
  if (ctx.packageRoot !== null && resolve(ctx.packageRoot) !== resolve(ctx.repositoryRoot)
    && isSameOrInsidePath(nearestRealPath(ctx.packageRoot), realAbs)) return true;
  return realAbs !== abs && referenceIsAegisInternals(realAbs, ctx, 1);
}

/**
 * @param {string} ref
 * @param {AntiBypassContext} ctx
 * @param {number} [depth]
 * @returns {boolean}
 */
function referenceIsAegisInternals(ref, ctx, depth = 0) {
  const normalized = normalizeReference(ref);
  if (!normalized) return false;
  if (aegisInternalsMarkerPattern.test(normalized)) return true;
  const pathPart = normalized.split(/[?#]/u)[0] ?? '';
  if (/^https?:\/\//iu.test(pathPart)) return false;
  const abs = isAbsolute(pathPart) ? resolve(pathPart) : resolve(ctx.repositoryRoot, pathPart);
  if (relIsAegisInternals(repoRelativeOrNull(ctx.repositoryRoot, abs), ctx)) return true;
  if (absIsInsidePackage(abs, ctx)) return true;
  return depth === 0 && realAbsIsAegisInternals(abs, ctx);
}

/**
 * @param {string} ref
 * @param {AntiBypassContext} ctx
 * @returns {boolean}
 */
function referenceIsAegisGovernance(ref, ctx) {
  const normalized = normalizeReference(ref);
  if (isAegisGovernancePath(normalized)) return true;
  const pathPart = normalized.split(/[?#]/u)[0] ?? '';
  if (!pathPart || /^https?:\/\//iu.test(pathPart)) return false;
  const abs = isAbsolute(pathPart) ? resolve(pathPart) : resolve(ctx.repositoryRoot, pathPart);
  const rel = repoRelativeOrNull(ctx.repositoryRoot, abs);
  if (rel !== null && isAegisGovernancePath(rel)) return true;
  const realRel = repoRelativeOrNull(ctx.repositoryRoot, nearestRealPath(abs));
  return realRel !== null && isAegisGovernancePath(realRel);
}

function stripLeadingEnvOnly(segment) {
  let rest = segment.trim();
  for (let i = 0; i < 32 && rest.length > 0; i += 1) {
    const varMatch = rest.match(leadingVarAssignPattern);
    if (varMatch) { rest = rest.slice(varMatch[0].length); continue; }
    const envMatch = rest.match(leadingEnvCmdPattern);
    if (envMatch) { rest = stripLeadingEnvOptions(rest.slice(envMatch[0].length)); continue; }
    break;
  }
  return rest;
}

// Prefixo executável oficial: o restante do segmento ainda é auditado, então
// `npx @farifran/aegis observe --file <internos>` continua negado.
const officialExecPrefixPatterns = [
  /^(?:[^\s]+\/)?aegis(?:-mcp)?(?=\s|$)/u,
  /^(?:[^\s]+\/)?(?:bin\/)?aegis(?:_mcp)?\.mjs(?=\s|$)/u,
  /^(?:[^\s]+\/)?lib\/aegis_cli\.mjs(?=\s|$)/u,
  /^node\s+(?:[^\s]+\/)?(?:bin\/aegis(?:_mcp)?\.mjs|lib\/aegis_cli\.mjs)(?=\s|$)/u,
  /^npx\s+(?:(?:-y|--yes)\s+)*(?:(?:-p|--package)\s+@farifran\/aegis\s+|--package=@farifran\/aegis\s+)?(?:@farifran\/aegis|aegis|aegis-mcp)(?=\s|$)/u,
];

/**
 * @param {string} segment
 * @returns {string | null} restante após o executável oficial, ou null
 */
function officialExecRemainder(segment) {
  const rest = stripLeadingEnvOnly(segment);
  for (const pattern of officialExecPrefixPatterns) {
    const match = rest.match(pattern);
    if (match) return rest.slice(match[0].length);
  }
  return null;
}

function shellTokens(segment) {
  return segment.split(/[\s"'`=<>|&;()]+/u).map((t) => t.trim()).filter(Boolean);
}

const shellSearchListVerbs = new Set(['grep', 'egrep', 'fgrep', 'rg', 'find', 'ls', 'tree', 'du']);
const shellWriteIntentPattern = /(?:>>?|\b(?:tee|cp|mv|rm|touch|ln|install|dd|truncate|chmod|writeFile|writeFileSync)\b|\b(?:sed|perl)\b[^|;]*\s-i\b)/iu;
const testReporterTokenPattern = /--test-reporter=(?:\.\/)?node_modules\/@farifran\/aegis\/lib\/lib\/node_test_reporter\.mjs\b/gu;

/**
 * @param {string} segment
 * @param {AntiBypassContext} ctx
 * @returns {'internals' | 'governance' | null}
 */
function shellSegmentAntiBypassHit(segment, ctx) {
  let cleaned = segment.replace(testReporterTokenPattern, '--test-reporter=<aegis>');
  // Metadado de pacote (`npm ls @farifran/aegis`) não lê internos.
  if (/^(?:npm|yarn|pnpm)\s+(?:ls|list|view|info|outdated)\b/u.test(stripLeadingEnvOnly(cleaned))) {
    cleaned = cleaned.replace(/@farifran\/aegis(?=$|\s)/gu, '@farifran/aegis-pkg');
  }
  const remainder = officialExecRemainder(cleaned);
  const audited = remainder ?? cleaned;
  if (aegisInternalsMarkerPattern.test(audited)) return 'internals';
  const tokens = shellTokens(audited);
  // `node_modules` nu em shell só é varredura sob verbo de busca/lista
  // (abaixo); como alvo de ferramenta de leitura ele já é negado direto.
  const bareDepsTokens = new Set(['node_modules', './node_modules', 'node_modules/']);
  if (tokens.some((token) => !bareDepsTokens.has(normalizeReference(token))
    && referenceIsAegisInternals(token, ctx))) return 'internals';
  const verb = basename(stripLeadingEnvOnly(cleaned).split(/\s+/u)[0] ?? '');
  if (remainder === null && shellSearchScansInternals(verb, cleaned, tokens, ctx)) return 'internals';
  if (tokens.some((token) => referenceIsAegisGovernance(token, ctx)) && shellWriteIntentPattern.test(audited)) {
    return 'governance';
  }
  return null;
}

function shellSearchScansInternals(verb, cleaned, tokens, ctx) {
  if (!shellSearchListVerbs.has(verb)) return false;
  const bareDeps = tokens.some((token) => ['node_modules', './node_modules', 'node_modules/', '@farifran', '@farifran/aegis'].includes(normalizeReference(token)));
  if (bareDeps) return true;
  const scansRoot = tokens.some((token) => ['.', './'].includes(token) || resolve(token) === resolve(ctx.repositoryRoot));
  const recursiveGrep = ['grep', 'egrep', 'fgrep'].includes(verb)
    && (/\s-[A-Za-z]*[rR]/u.test(cleaned) || cleaned.includes('--recursive'))
    && !/--exclude-dir=(?:["'])?node_modules/u.test(cleaned);
  const findRoot = verb === 'find' && !(cleaned.includes('-prune') && cleaned.includes('node_modules'));
  return scansRoot && (recursiveGrep || findRoot);
}

/**
 * @param {string} command
 * @param {AntiBypassContext} ctx
 * @returns {'internals' | 'governance' | null}
 */
function commandAntiBypassHit(command, ctx) {
  for (const segment of command.split(/(?:&&|\|\||;|\n|\|)/u)) {
    if (!segment.trim()) continue;
    const hit = shellSegmentAntiBypassHit(segment, ctx);
    if (hit) return hit;
  }
  return null;
}

function antiBypassAllow(selfDev) {
  return {
    allowed: true, code: null, reason: null, fixHint: null,
    limitation: ANTI_BYPASS_LIMITATION, selfDev,
  };
}

function antiBypassDeny(hit, selfDev) {
  const governance = hit === 'governance';
  return {
    allowed: false,
    code: governance ? 'AEGIS_GOVERNANCE_PATH_DENIED' : 'AEGIS_INTERNALS_DENIED',
    reason: governance
      ? 'Edição/escrita em arquivo de governança do Aegis bloqueada no fluxo governado (config/hooks do adaptador): declarar selfDev ou remover o hook é bypass, não configuração do modelo.'
      : 'Leitura/edição de internos do Aegis bloqueada no fluxo governado (caixa-preta): o modelo opera pelo envelope, não pelo código do harness.',
    fixHint: `Use ${aegisCommand} observe/act (ou MCP aegis_observe/aegis_act); desenvolvimento do próprio Aegis exige humano declarar "selfDev": true em .harness/config/project.json.`,
    limitation: ANTI_BYPASS_LIMITATION,
    selfDev,
  };
}

/**
 * Avalia o anti-bypass Fase 4 para uma chamada de ferramenta do modelo.
 * Permitido: produto do consumidor, outros pacotes, leitura da config,
 * execução oficial do Aegis e tudo sob `selfDev: true` declarado.
 * Negado (fail-closed): internos do pacote/vendorizado/shim via leitura,
 * busca, web, shell ou edição; escrita em governança via edição/shell.
 * Config inválida ao resolver `selfDev` propaga erro para o chamador negar.
 * @param {{
 *   repositoryRoot: string,
 *   packageRoot?: string | null,
 *   toolName?: string,
 *   command?: string | null,
 *   targetPaths?: string[],
 *   selfDev?: boolean,
 * }} options
 */
export function evaluateAntiBypass({
  repositoryRoot,
  packageRoot = null,
  toolName = '',
  command = null,
  targetPaths = [],
  selfDev,
}) {
  const declaredSelfDev = typeof selfDev === 'boolean'
    ? selfDev
    : loadProjectConfig(repositoryRoot).selfDev;
  if (declaredSelfDev || isOfficialAegisHookTool(toolName)) return antiBypassAllow(declaredSelfDev);
  const ctx = {
    repositoryRoot,
    packageRoot,
    vendored: existsSync(resolve(repositoryRoot, 'lib/aegis_cli.mjs'))
      || (packageRoot !== null && resolve(packageRoot) === resolve(repositoryRoot)),
  };
  const hit = antiBypassHit({ command, targetPaths, toolName }, ctx);
  return hit ? antiBypassDeny(hit, declaredSelfDev) : antiBypassAllow(declaredSelfDev);
}

function antiBypassHit({ command, targetPaths, toolName }, ctx) {
  if (typeof command === 'string' && command.trim()) {
    const commandHit = commandAntiBypassHit(command.slice(0, maxShellSafetyInputChars), ctx);
    if (commandHit) return commandHit;
  }
  const readOnly = isReadOnlyHookTool(toolName);
  for (const target of targetPaths) {
    if (referenceIsAegisInternals(target, ctx)) return 'internals';
    if (!readOnly && referenceIsAegisGovernance(target, ctx)) return 'governance';
  }
  return null;
}
