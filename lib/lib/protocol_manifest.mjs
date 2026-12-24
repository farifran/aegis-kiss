import { aegisCommand } from './command_name.mjs';

export const CONTRACT_STAMP_SCHEMA = 'aegis.contract_verified.v2';
export const REVIEW_STAMP_SCHEMA = 'aegis.contract_review_stamp.v2';
export const CONTRACT_SEMANTICS_SCHEMA = 'aegis.contract_semantics.v1';
export const CHECK_PASS_STAMP_SCHEMA = 'aegis.check_pass.v3';
export const CHECK_PASS_VALIDATOR_VERSION = 1;
export const DIFF_REVIEW_STAMP_SCHEMA = 'aegis.diff_review_stamp.v1';

/**
 * Sequência canônica de selo do contrato (fonte única dos textos de hint):
 * ação projetada por observe/act (reviewer independente em risco alto) -> selo humano no terminal.
 * @param {{ reseal?: boolean, markdown?: boolean }} [options]
 */
export function buildContractSealFlow({ reseal = false, markdown = false } = {}) {
  const wrap = (cmd) => (markdown ? `\`${cmd}\`` : cmd);
  const observeCommand = wrap(`${aegisCommand} observe`);
  const sealCommand = wrap(`${aegisCommand} verify-contract`);
  return `siga a ação projetada por ${observeCommand} via act (risco alto: reviewer independente atesta pela ação projetada) e peça ao humano para ${reseal ? 're-selar' : 'selar'} no terminal com ${sealCommand}`;
}

/**
 * @typedef {{
 *   file?: string | null,
 *   line?: number | null,
 *   token?: string | null,
 *   section?: string | null,
 *   symbol?: string | null,
 *   field?: string | null,
 *   source?: string | null,
 * }} ContractDiagnosticEvidence
 */

/**
 * @typedef {{
 *   code: string,
 *   message: string,
 *   action: string,
 *   evidence: ContractDiagnosticEvidence | null,
 * }} ContractDiagnostic
 */

/**
 * @param {string} prefix
 * @param {string} [suffix]
 */
function revalidateHint(prefix, suffix = '') {
  return `${prefix}${suffix} e reenvie pela ação projetada de ${aegisCommand} observe via act.`;
}

/** @type {Map<string, { code: string, defaultAction: (evidence?: ContractDiagnosticEvidence | null) => string }>} */
export const CONTRACT_ERROR_CATALOG = new Map([
  ['HUMAN_SEAL_REQUIRED', {
    code: 'HUMAN_SEAL_REQUIRED',
    defaultAction: () => `Valide o contrato: ${buildContractSealFlow()}.`,
  }],
  ['HUMAN_SEAL_TTY_REQUIRED', {
    code: 'HUMAN_SEAL_TTY_REQUIRED',
    defaultAction: () => `Execute ${aegisCommand} verify-contract diretamente em um terminal interativo (TTY) para selar o contrato.`,
  }],
  ['HUMAN_SEAL_CANCELLED', {
    code: 'HUMAN_SEAL_CANCELLED',
    defaultAction: () => `Selo cancelado; quando estiver pronto, rode ${aegisCommand} verify-contract no terminal e confirme com "s".`,
  }],
  ['DIFF_REVIEW_REQUIRED', {
    code: 'DIFF_REVIEW_REQUIRED',
    defaultAction: () => `Execute revisão independente do diff verificado e ateste S4.2 pela ação projetada de ${aegisCommand} observe via act (attest_diff_review, com reviewer e reviewDigest).`,
  }],
  ['DIFF_REVIEW_STALE', {
    code: 'DIFF_REVIEW_STALE',
    defaultAction: () => `Feche pela ação projetada de ${aegisCommand} observe via act (close) e re-ateste S4.2 do diff atual pela ação projetada (attest_diff_review).`,
  }],
  ['DIFF_REVIEW_INVALID', {
    code: 'DIFF_REVIEW_INVALID',
    defaultAction: () => `Substitua o atestado S4.2 inválido atestando novamente pela ação projetada de ${aegisCommand} observe via act (attest_diff_review).`,
  }],
  ['CONTRACT_MISSING', {
    code: 'CONTRACT_MISSING',
    defaultAction: () => `Envie a decisão pela ação projetada de ${aegisCommand} observe via act (submit_decision).`,
  }],
  ['CONTRACT_MD_ONLY', {
    code: 'CONTRACT_MD_ONLY',
    defaultAction: () => `contract.md sem contract.json não é contrato: é só render somente leitura. Envie a decisão pela ação projetada de ${aegisCommand} observe via act (submit_decision).`,
  }],
  ['CONTRACT_UNSAFE', {
    code: 'CONTRACT_UNSAFE',
    defaultAction: () => `Substitua o contrato por um contract.json regular válido dentro do repositório e siga a ação projetada de ${aegisCommand} observe via act.`,
  }],
  ['CONTRACT_EMPTY', {
    code: 'CONTRACT_EMPTY',
    defaultAction: () => `Preencha a decisão (scope, authorizedFiles, scenarios AC-1..N) e envie pela ação projetada de ${aegisCommand} observe via act (submit_decision).`,
  }],
  ['CONTRACT_INSUFFICIENT_SCENARIOS', {
    code: 'CONTRACT_INSUFFICIENT_SCENARIOS',
    defaultAction: () => revalidateHint('Adicione ao menos 2 cenários completos [kind,title,given,when,then] em scenarios (kind: main|failure|boundary|invariant)'),
  }],
  ['CONTRACT_MISSING_SCENARIO_IDS', {
    code: 'CONTRACT_MISSING_SCENARIO_IDS',
    defaultAction: () => revalidateHint('Mantenha ao menos 2 cenários em scenarios (IDs AC-1..N são gerados)'),
  }],
  ['CONTRACT_PENDING_MARKER', {
    code: 'CONTRACT_PENDING_MARKER',
    defaultAction: (ev) => revalidateHint(
      ev?.field
        ? `Resolva ou remova o marcador pendente no campo ${ev.field} do decision JSON`
        : 'Resolva ou remova os marcadores pendentes no decision JSON',
    ),
  }],
  ['CONTRACT_OUTSIDE_BOUNDARY', {
    code: 'CONTRACT_OUTSIDE_BOUNDARY',
    defaultAction: (ev) => revalidateHint(
      ev?.token
        ? `Remova "${ev.token}" de authorizedFiles ou mova-o para outOfScope`
        : 'Liste em authorizedFiles apenas caminhos dentro da fronteira de produto',
    ),
  }],
  ['CONTRACT_GENERIC_DIRECTORY', {
    code: 'CONTRACT_GENERIC_DIRECTORY',
    defaultAction: (ev) => revalidateHint(
      ev?.token
        ? `Substitua o diretório genérico "${ev.token}" em authorizedFiles pelos arquivos específicos`
        : 'Substitua diretórios genéricos em authorizedFiles por arquivos específicos',
    ),
  }],
  ['CONTRACT_EMPTY_FILES', {
    code: 'CONTRACT_EMPTY_FILES',
    defaultAction: () => revalidateHint('Liste ao menos 1 arquivo autorizado dentro da fronteira de produto em authorizedFiles'),
  }],
  ['CONTRACT_MISSING_FILE_REF', {
    code: 'CONTRACT_MISSING_FILE_REF',
    defaultAction: (ev) => revalidateHint(
      ev?.file
        ? `Se "${ev.file}" é arquivo a criar, escreva exatamente "${ev.file}:novo" em authorizedFiles; se é edição, corrija o caminho`
        : 'Se o caminho é arquivo a criar, escreva-o com sufixo ":novo" (ex.: "src/novo.ts:novo") em authorizedFiles; se é edição, corrija o caminho',
    ),
  }],
  ['CONTRACT_UNSAFE_FILE_REF', {
    code: 'CONTRACT_UNSAFE_FILE_REF',
    defaultAction: (ev) => revalidateHint(
      ev?.file
        ? `Remova ou substitua a referência insegura "${ev.file}" por um arquivo regular dentro do repositório`
        : 'Remova referências a symlinks, não-arquivos ou caminhos fora do repositório',
    ),
  }],
  ['CONTRACT_SYMBOL_NOT_FOUND', {
    code: 'CONTRACT_SYMBOL_NOT_FOUND',
    defaultAction: (ev) => revalidateHint(
      ev?.symbol && ev?.file
        ? `Corrija o nome do símbolo '${ev.symbol}' ou o arquivo "${ev.file}" no contrato`
        : 'Corrija o nome do símbolo citado no contrato para corresponder ao código real',
    ),
  }],
  ['CONTRACT_INVALID_RISK', {
    code: 'CONTRACT_INVALID_RISK',
    defaultAction: () => revalidateHint('Declare risk omitido (normal) ou "high" (risco alto) no decision JSON, sem linha de risco em decisions'),
  }],
  ['CONTRACT_INVALID_TIER', {
    code: 'CONTRACT_INVALID_TIER',
    defaultAction: () => revalidateHint('Declare tier omitido (cerimônia padrão) ou "S" (trivial elegível) no decision JSON'),
  }],
  ['CONTRACT_TIER_S_INELIGIBLE', {
    code: 'CONTRACT_TIER_S_INELIGIBLE',
    defaultAction: () => revalidateHint('Remova tier:"S" e use a cerimônia padrão (2 cenários), ou reduza para 1 arquivo existente JS/TS/docs, 1 scope, 1 cenário, sem decisions/outOfScope e sem risco alto/sensível'),
  }],
  ['CONTRACT_ARCHITECTURE_VIOLATION', {
    code: 'CONTRACT_ARCHITECTURE_VIOLATION',
    defaultAction: () => revalidateHint('Corrija a violação de ARCHITECTURE.md no contrato'),
  }],
  ['CONTRACT_HEAD_MISMATCH', {
    code: 'CONTRACT_HEAD_MISMATCH',
    defaultAction: () => `Gere um brief novo pela ação projetada de ${aegisCommand} observe via act (start) antes de validar e selar o contrato.`,
  }],
  ['CONTRACT_CONTINUITY_FAILED', {
    code: 'CONTRACT_CONTINUITY_FAILED',
    defaultAction: () => revalidateHint('Restaure o cenário AC-* removido ou declare a aposentadoria em decisions do decision JSON'),
  }],
  ['CONTRACT_REVIEW_REQUIRED', {
    code: 'CONTRACT_REVIEW_REQUIRED',
    defaultAction: () => `Registre a revisão S4.1 independente (risco alto) pela ação projetada de ${aegisCommand} observe via act (attest_review, com reviewer e reviewDigest; em risco normal, substitua/remova o contract-review.json residual).`,
  }],
  ['CONTRACT_INVALID', {
    code: 'CONTRACT_INVALID',
    defaultAction: () => revalidateHint('Corrija os erros reportados no contrato (decision.json/contract.json)'),
  }],
]);

/**
 * @param {string} code
 * @param {{ message: string, action?: string | null, evidence?: ContractDiagnosticEvidence | null }} options
 * @returns {ContractDiagnostic}
 */
export function buildContractDiagnostic(code, { message, action = null, evidence = null }) {
  const entry = CONTRACT_ERROR_CATALOG.get(code) ?? CONTRACT_ERROR_CATALOG.get('CONTRACT_INVALID');
  const resolvedCode = entry ? entry.code : 'CONTRACT_INVALID';
  const normalizedEvidence = evidence ?? null;
  const fallbackAction = entry
    ? entry.defaultAction(normalizedEvidence)
    : revalidateHint('Corrija os erros reportados no contrato (decision.json/contract.json)');
  const resolvedAction = typeof action === 'string' && action.length > 0 ? action : fallbackAction;
  return {
    code: resolvedCode,
    message,
    action: resolvedAction,
    evidence: normalizedEvidence,
  };
}

/**
 * @param {string} code
 * @param {ContractDiagnostic | null | undefined} [primaryDiagnostic]
 * @returns {string | null}
 */
export function resolveContractFixHint(code, primaryDiagnostic = null) {
  if (primaryDiagnostic && primaryDiagnostic.code === code && typeof primaryDiagnostic.action === 'string' && primaryDiagnostic.action.length > 0) {
    return primaryDiagnostic.action;
  }
  const entry = CONTRACT_ERROR_CATALOG.get(code) ?? CONTRACT_ERROR_CATALOG.get('CONTRACT_INVALID');
  return entry ? entry.defaultAction(primaryDiagnostic?.evidence ?? null) : null;
}
