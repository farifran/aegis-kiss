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

const eventNameAliases = new Map([
  ['pretooluse', 'PreToolUse'],
  ['userpromptsubmit', 'UserPromptSubmit'],
  ['beforesubmitprompt', 'UserPromptSubmit'],
  ['stop', 'Stop'],
  ['precompact', 'PreCompact'],
]);

const shellToolNames = new Set(['run_command', 'bash', 'shell', 'terminal']);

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
