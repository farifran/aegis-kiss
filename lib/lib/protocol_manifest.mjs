import { aegisCommand } from './command_name.mjs';

export const CONTRACT_STAMP_SCHEMA = 'aegis.contract_verified.v2';
export const LEGACY_CONTRACT_STAMP_SCHEMA = 'aegis.contract_verified.v1';
export const REVIEW_STAMP_SCHEMA = 'aegis.contract_review_stamp.v2';
export const LEGACY_REVIEW_STAMP_SCHEMA = 'aegis.contract_review_stamp.v1';
export const CONTRACT_SEMANTICS_SCHEMA = 'aegis.contract_semantics.v1';
export const CHECK_PASS_STAMP_SCHEMA = 'aegis.check_pass.v3';
export const CHECK_PASS_VALIDATOR_VERSION = 1;
export const DIFF_REVIEW_STAMP_SCHEMA = 'aegis.diff_review_stamp.v1';

export const scopeHeadingPattern = /(?:escopo|scope|objetivo)/iu;
export const targetHeadingPattern = /(?:arquivos|caminhos|files|paths|superf[ií]cie)/iu;
export const outOfScopeHeadingPattern = /(?:fora do escopo|out of scope)/iu;
export const decisionsHeadingPattern = /(?:decisões|decisoes|decisions)/iu;
export const casesHeadingPattern = /(?:casos|provas?|cen[aá]rios|aceita[cç][aã]o|tests?|acceptance)/iu;

export const CONTRACT_SECTIONS = Object.freeze({
  scope: Object.freeze({ title: 'Escopo', required: true, pattern: scopeHeadingPattern }),
  files: Object.freeze({ title: 'Arquivos', required: true, pattern: targetHeadingPattern }),
  outOfScope: Object.freeze({ title: 'Fora do escopo', required: false, pattern: outOfScopeHeadingPattern }),
  decisions: Object.freeze({ title: 'Decisões', required: false, pattern: decisionsHeadingPattern }),
  cases: Object.freeze({ title: 'Casos de prova', required: true, pattern: casesHeadingPattern }),
});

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
 * @deprecated Legado Markdown: JSON compacto é o padrão de autoria desde 2026-12-20.
 * Mantido apenas para o leitor legado/migração e testes de paridade.
 * Esqueleto mínimo e compacto derivado diretamente de `CONTRACT_SECTIONS`.
 * Substituindo `<caminho>` por um caminho válido dentro da fronteira, o contrato passa em `verifyContractMarkdown`.
 */
export function buildContractSkeletonTemplate() {
  return [
    '# Contrato',
    '',
    `## ${CONTRACT_SECTIONS.scope.title}`,
    '- Descreva a mudança objetiva.',
    '',
    `## ${CONTRACT_SECTIONS.files.title}`,
    '- `<caminho>`',
    '',
    `## ${CONTRACT_SECTIONS.decisions.title}`,
    '- Risco: normal',
    '',
    `## ${CONTRACT_SECTIONS.cases.title}`,
    '### AC-1: fluxo principal',
    '- Dado: contexto inicial',
    '- Quando: ação executada',
    '- Então: resultado esperado',
    '### AC-2: falha ou fronteira',
    '- Dado: entrada inválida',
    '- Quando: ação executada',
    '- Então: erro controlado',
  ].join('\n');
}

/**
 * @typedef {{
 *   file?: string | null,
 *   line?: number | null,
 *   token?: string | null,
 *   section?: string | null,
 *   symbol?: string | null,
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
    defaultAction: () => `Envie a decisão compacta pela ação projetada de ${aegisCommand} observe via act (submit_decision; contract.md legado migra pela ação projetada migrate_contract).`,
  }],
  ['CONTRACT_UNSAFE', {
    code: 'CONTRACT_UNSAFE',
    defaultAction: () => `Substitua o contrato por um arquivo regular válido dentro do repositório e siga a ação projetada de ${aegisCommand} observe via act (contract.json padrão; legado migra por migrate_contract).`,
  }],
  ['CONTRACT_EMPTY', {
    code: 'CONTRACT_EMPTY',
    defaultAction: () => `Preencha a decisão compacta (scope, authorizedFiles, scenarios AC-1..N) e envie pela ação projetada de ${aegisCommand} observe via act (submit_decision).`,
  }],
  ['CONTRACT_MISSING_SECTION', {
    code: 'CONTRACT_MISSING_SECTION',
    defaultAction: (ev) => revalidateHint(
      ev?.section
        ? `Preencha o campo obrigatório correspondente a "${ev.section}" no decision JSON (scope, authorizedFiles, scenarios)`
        : 'Preencha os campos obrigatórios do decision JSON (scope, authorizedFiles, scenarios)',
    ),
  }],
  ['CONTRACT_INSUFFICIENT_SCENARIOS', {
    code: 'CONTRACT_INSUFFICIENT_SCENARIOS',
    defaultAction: () => revalidateHint('Adicione ao menos 2 cenários completos [title,given,when,then] em scenarios'),
  }],
  ['CONTRACT_MISSING_SCENARIO_IDS', {
    code: 'CONTRACT_MISSING_SCENARIO_IDS',
    defaultAction: () => revalidateHint('Mantenha ao menos 2 cenários em scenarios (IDs AC-1..N são gerados)'),
  }],
  ['CONTRACT_PENDING_MARKER', {
    code: 'CONTRACT_PENDING_MARKER',
    defaultAction: (ev) => revalidateHint(
      ev?.line
        ? `Resolva ou remova o marcador pendente (linha ${ev.line} do contrato legado; prefira migrar e corrigir o decision JSON)`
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
        ? `Corrija o caminho "${ev.file}" ou marque-o com sufixo ":novo" em authorizedFiles`
        : 'Corrija o caminho inexistente ou marque-o com sufixo ":novo" em authorizedFiles',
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
  ['CONTRACT_STAMP_VERSION_MISMATCH', {
    code: 'CONTRACT_STAMP_VERSION_MISMATCH',
    defaultAction: () => `Carimbo legado v1 detectado; migre re-selando o contrato: ${buildContractSealFlow({ reseal: true })}.`,
  }],
  ['CONTRACT_INVALID', {
    code: 'CONTRACT_INVALID',
    defaultAction: () => revalidateHint('Corrija os erros reportados no contrato (decision.json/contract.json padrão)'),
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
    : revalidateHint('Corrija os erros reportados no contrato (decision.json/contract.json padrão)');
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
