import { evaluateTierSDiffBudget } from './contract_json.mjs';
import { readSafeContract } from './contract_verifier.mjs';
import { collectReviewDeltaPacket } from './review_delta.mjs';

const tierSDocsPathPattern = /\.(?:md|mdx|txt|rst)$/iu;

// Tier S só-docs: sem código alterado não há comportamento executável para
// rastrear AC->teste; a suíte continua rodando (regressão) e a dispensa é
// avisada, nunca silenciosa. Qualquer arquivo de código/teste no diff
// restaura a cobrança integral.
export function isTierSDocsOnly(contractData, changedProductFiles, changedTestFiles) {
  if (contractData?.tier !== 'S' || changedTestFiles.length > 0) return false;
  const authorizedPath = String(contractData.authorizedFiles?.[0]?.path ?? '');
  return tierSDocsPathPattern.test(authorizedPath)
    && changedProductFiles.every((relPath) => tierSDocsPathPattern.test(relPath));
}

function readTierSAuthorizedPath(repositoryRoot, contractPath) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status !== 'OK' || contractRead.data?.tier !== 'S') return null;
  const authorizedPath = String(contractRead.data.authorizedFiles?.[0]?.path ?? '')
    .replace(/^\.\//u, '').replaceAll('\\', '/');
  return authorizedPath || null;
}

/**
 * Tier S no check: orçamento de diff do único arquivo autorizado. Estourar
 * o teto (ou delta indisponível/binário) não rebaixa em silêncio — bloqueia
 * até o autor migrar para a cerimônia padrão e o humano re-selar. CI,
 * --skip-diff e --allow mantêm a semântica já existente dessas vias.
 */
export function runTierSDiffBudgetStage({ repositoryRoot, contractPath, ci, skipDiff, allowPaths, baseCommitSha, changedFiles, results }, pushStageResult) {
  if (ci || skipDiff || allowPaths.length > 0) return;
  const authorizedPath = readTierSAuthorizedPath(repositoryRoot, contractPath);
  if (!authorizedPath) return;
  const packet = collectReviewDeltaPacket({ repositoryRoot, baseCommitSha });
  const fileChanged = changedFiles.includes(authorizedPath)
    || Boolean(packet.available && packet.changedFiles.some((item) => /** @type {{ path: string }} */ (item).path === authorizedPath));
  const budget = evaluateTierSDiffBudget(packet, authorizedPath, fileChanged);
  if (budget.ok) return;
  pushStageResult(results, {
    name: 'tier_s',
    ok: false,
    failCode: 'TIER_S_DIFF_BUDGET_EXCEEDED',
    summary: `Tier S excedido em ${authorizedPath}: ${budget.reason}`,
    fixHint: 'Reduza a alteração ao teto Tier S ou remova tier:"S", complete a cerimônia padrão (2 cenários) e peça ao humano para re-selar.',
    details: [`${authorizedPath}: ${budget.changedLines ?? 'desconhecido'} linha(s) alterada(s), teto ${budget.maxChangedLines}`],
  });
}
