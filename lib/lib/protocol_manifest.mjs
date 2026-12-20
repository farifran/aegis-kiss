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
 * revisão proporcional (normal: auto-revisão; alto: reviewer independente + record-review PASS) -> dry-run -> selo humano no terminal.
 * @param {{ reseal?: boolean, markdown?: boolean }} [options]
 */
export function buildContractSealFlow({ reseal = false, markdown = false } = {}) {
  const wrap = (cmd) => (markdown ? `\`${cmd}\`` : cmd);
  const dryRunCommand = wrap(`${aegisCommand} verify-contract --dry-run`);
  const recordCommand = wrap(`${aegisCommand} record-review PASS`);
  const sealCommand = wrap(`${aegisCommand} verify-contract`);
  return `faça revisão proporcional (normal: auto-revisão; alto: reviewer independente + ${recordCommand}), rode ${dryRunCommand} e peça ao humano para ${reseal ? 're-selar' : 'selar'} no terminal com ${sealCommand}`;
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
  return `${prefix}${suffix} e revalide com ${aegisCommand} verify-contract --dry-run.`;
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
    defaultAction: () => `Execute revisão independente do diff verificado e registre o atestado S4.2 com ${aegisCommand} record-review --stage S4.2 PASS --reviewer <id> --review-digest <sha256>.`,
  }],
  ['DIFF_REVIEW_STALE', {
    code: 'DIFF_REVIEW_STALE',
    defaultAction: () => `Rode ${aegisCommand} check e re-registre a revisão S4.2 do diff atual com ${aegisCommand} record-review --stage S4.2 PASS --reviewer <id> --review-digest <sha256>.`,
  }],
  ['DIFF_REVIEW_INVALID', {
    code: 'DIFF_REVIEW_INVALID',
    defaultAction: () => `Substitua .harness/runtime/diff-review.json registrando novamente a revisão S4.2 com ${aegisCommand} record-review --stage S4.2 PASS --reviewer <id> --review-digest <sha256>.`,
  }],
  ['CONTRACT_MISSING', {
    code: 'CONTRACT_MISSING',
    defaultAction: () => `Escreva .harness/runtime/decision.json compacto e rode ${aegisCommand} apply (contract.md legado existente: ${aegisCommand} migrate-contract).`,
  }],
  ['CONTRACT_UNSAFE', {
    code: 'CONTRACT_UNSAFE',
    defaultAction: () => 'Substitua o contrato por um arquivo regular válido dentro do repositório (contract.json padrão; contract.md legado migra com migrate-contract).',
  }],
  ['CONTRACT_EMPTY', {
    code: 'CONTRACT_EMPTY',
    defaultAction: () => `Preencha .harness/runtime/decision.json compacto (scope, authorizedFiles, scenarios AC-1..N) e rode ${aegisCommand} apply.`,
  }],
  ['CONTRACT_MISSING_SECTION', {
    code: 'CONTRACT_MISSING_SECTION',
    defaultAction: (ev) => revalidateHint(
      ev?.section
        ? `Adicione a seção obrigatória "## ${ev.section}" em .harness/runtime/contract.md`
        : `Adicione as seções obrigatórias (## ${CONTRACT_SECTIONS.scope.title}, ## ${CONTRACT_SECTIONS.files.title}, ## ${CONTRACT_SECTIONS.cases.title}) em .harness/runtime/contract.md`,
    ),
  }],
  ['CONTRACT_INSUFFICIENT_SCENARIOS', {
    code: 'CONTRACT_INSUFFICIENT_SCENARIOS',
    defaultAction: () => revalidateHint(`Adicione ao menos 2 cenários completos (Dado:/Quando:/Então:) em "## ${CONTRACT_SECTIONS.cases.title}"`),
  }],
  ['CONTRACT_MISSING_SCENARIO_IDS', {
    code: 'CONTRACT_MISSING_SCENARIO_IDS',
    defaultAction: () => revalidateHint(`Atribua 1 ID único AC-* por cenário em "## ${CONTRACT_SECTIONS.cases.title}"`),
  }],
  ['CONTRACT_PENDING_MARKER', {
    code: 'CONTRACT_PENDING_MARKER',
    defaultAction: (ev) => revalidateHint(
      ev?.line
        ? `Resolva ou remova o marcador pendente em contract.md:L${ev.line}`
        : 'Resolva ou remova os marcadores pendentes em .harness/runtime/contract.md',
    ),
  }],
  ['CONTRACT_OUTSIDE_BOUNDARY', {
    code: 'CONTRACT_OUTSIDE_BOUNDARY',
    defaultAction: (ev) => revalidateHint(
      ev?.token
        ? `Remova "${ev.token}" de "## ${CONTRACT_SECTIONS.files.title}" ou mova-o para "## ${CONTRACT_SECTIONS.outOfScope.title}"`
        : `Liste em "## ${CONTRACT_SECTIONS.files.title}" apenas caminhos dentro da fronteira de produto`,
    ),
  }],
  ['CONTRACT_GENERIC_DIRECTORY', {
    code: 'CONTRACT_GENERIC_DIRECTORY',
    defaultAction: (ev) => revalidateHint(
      ev?.token
        ? `Substitua o diretório genérico "${ev.token}" em "## ${CONTRACT_SECTIONS.files.title}" pelos arquivos específicos`
        : `Substitua diretórios genéricos em "## ${CONTRACT_SECTIONS.files.title}" por arquivos específicos`,
    ),
  }],
  ['CONTRACT_EMPTY_FILES', {
    code: 'CONTRACT_EMPTY_FILES',
    defaultAction: () => revalidateHint(`Liste ao menos 1 arquivo autorizado dentro da fronteira de produto em "## ${CONTRACT_SECTIONS.files.title}"`),
  }],
  ['CONTRACT_MISSING_FILE_REF', {
    code: 'CONTRACT_MISSING_FILE_REF',
    defaultAction: (ev) => revalidateHint(
      ev?.file
        ? `Corrija o caminho "${ev.file}" ou marque-o com [novo] em "## ${CONTRACT_SECTIONS.files.title}"`
        : `Corrija o caminho inexistente ou marque-o com [novo] em "## ${CONTRACT_SECTIONS.files.title}"`,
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
    defaultAction: () => revalidateHint(`Declare "- Risco: normal" ou "- Risco: alto" uma única vez em "## ${CONTRACT_SECTIONS.decisions.title}"`),
  }],
  ['CONTRACT_ARCHITECTURE_VIOLATION', {
    code: 'CONTRACT_ARCHITECTURE_VIOLATION',
    defaultAction: () => revalidateHint('Corrija a violação de ARCHITECTURE.md no contrato'),
  }],
  ['CONTRACT_HEAD_MISMATCH', {
    code: 'CONTRACT_HEAD_MISMATCH',
    defaultAction: () => `Rode ${aegisCommand} brief novamente antes de validar e selar o contrato.`,
  }],
  ['CONTRACT_CONTINUITY_FAILED', {
    code: 'CONTRACT_CONTINUITY_FAILED',
    defaultAction: () => `Restaure o AC-* removido ou declare '- Aposenta AC-N: <motivo>' em ## ${CONTRACT_SECTIONS.decisions.title}.`,
  }],
  ['CONTRACT_REVIEW_REQUIRED', {
    code: 'CONTRACT_REVIEW_REQUIRED',
    defaultAction: () => `Registre a revisão S4.1 independente (risco alto) com ${aegisCommand} record-review PASS --reviewer <id> --review-digest <sha256> (ou substitua/remova .harness/runtime/contract-review.json se residual em risco normal).`,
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
