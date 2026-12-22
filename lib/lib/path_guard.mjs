import { dirname, resolve } from 'node:path';
import {
  buildContractSealFlow,
  readSafeContract,
  validateContractStamp,
  verifyContract,
} from './contract_verifier.mjs';
import {
  isEditableProductPath,
  isPathCovered,
  isProtectedPath,
  loadProjectConfig,
  normalizeAllowPaths,
  normalizeRepoRelativePath,
  resolveSourceRoots,
  sourceRootsLabel,
} from './workspace_observer.mjs';
import { aegisCommand } from './command_name.mjs';

function classifyStampFailure(stampCode) {
  if (stampCode === 'CONTRACT_MD_ONLY') {
    return {
      code: 'CONTRACT_MD_ONLY',
      fixHint: `contract.md sem contract.json não é contrato: escreva .harness/runtime/decision.json compacto, rode ${aegisCommand} apply e valide o contrato: ${buildContractSealFlow()}.`,
    };
  }
  if (stampCode === 'CONTRACT_STAMP_VERSION_MISMATCH') {
    return {
      code: 'CONTRACT_STAMP_VERSION_MISMATCH',
      fixHint: `Selo incompatível com o contrato atual; re-sele o contrato: ${buildContractSealFlow({ reseal: true })}.`,
    };
  }
  if (stampCode === 'CONTRACT_STAMP_MISSING' || stampCode === 'CONTRACT_STAMP_INVALID') {
    return {
      code: 'CONTRACT_UNSEALED',
      fixHint: `Valide o contrato: ${buildContractSealFlow()}.`,
    };
  }
  if (stampCode === 'CONTRACT_STAMP_STALE_DIGEST' || stampCode === 'CONTRACT_STAMP_STALE_SOURCE_ROOTS') {
    return {
      code: 'CONTRACT_STAMP_STALE',
      fixHint: `Valide o contrato atualizado: ${buildContractSealFlow({ reseal: true })}.`,
    };
  }
  if (stampCode === 'CONTRACT_BASE_COMMIT_INVALID' || stampCode === 'CONTRACT_BASE_COMMIT_NOT_ANCESTOR') {
    return {
      code: 'CONTRACT_BASE_COMMIT_MISMATCH',
      fixHint: `Rode ${aegisCommand} brief novamente e valide o contrato: ${buildContractSealFlow({ reseal: true })}.`,
    };
  }
  return {
    code: 'CONTRACT_STAMP_INVALID',
    fixHint: `Valide o contrato novamente: ${buildContractSealFlow({ reseal: true })}.`,
  };
}

// JSON é a única autoria; contract.md é render somente leitura de contract.json.
const draftRuntimePaths = new Set([
  '.harness/runtime/contract.json',
  '.harness/runtime/decision.json',
]);

function denyPath(code, path, reason, fixHint) {
  return { allowed: false, code, path, reason, fixHint };
}

function allowPath(code, path, reason) {
  return { allowed: true, code, path, reason, fixHint: null };
}

function evaluateOutsideBoundaryDeny(relPath, roots, protectedPaths) {
  const protectedHit = isProtectedPath(relPath, protectedPaths);
  const code = protectedHit ? 'PROTECTED_PATH' : 'OUTSIDE_PRODUCT_ROOT';
  const reason = protectedHit
    ? `Arquivo protegido na fronteira do projeto: ${relPath} (não editável pela IA sem exceção humana).`
    : `Fora da fronteira de produto (${sourceRootsLabel(roots)}): IA só pode editar código em ${sourceRootsLabel(roots)}.`;
  const fixHint = protectedHit
    ? 'Não edite arquivos protegidos; proponha alternativa nos arquivos editáveis ou peça exceção humana.'
    : `Restrinja edições a ${sourceRootsLabel(roots)} ou peça ao humano para rodar ${aegisCommand} clean fora do ciclo de contrato.`;
  return denyPath(code, relPath, reason, fixHint);
}

function evaluateAllowPathsGuard({ repositoryRoot, relPath, allowPaths, roots, protectedPaths }) {
  const { normalized: normalizedAllow, invalid } = normalizeAllowPaths({
    repositoryRoot, allowPaths, sourceRoots: roots, protectedPaths, mode: 'first',
  });
  if (invalid.length > 0) {
    return denyPath(
      'INVALID_ALLOW_PATH',
      relPath,
      `--allow inválido fora da fronteira (${sourceRootsLabel(roots)}): ${invalid[0]}`,
      `Informe em --allow apenas arquivos editáveis dentro de ${sourceRootsLabel(roots)}.`,
    );
  }
  if (!isPathCovered(relPath, normalizedAllow)) {
    return denyPath(
      'OUTSIDE_ALLOW_LIST',
      relPath,
      `Arquivo fora da lista --allow (${normalizedAllow.join(', ')}).`,
      'Edite apenas os caminhos informados em --allow ou atualize a lista --allow.',
    );
  }
  return allowPath('ALLOW_LIST_MATCH', relPath, 'Autorizado via --allow.');
}

function evaluateContractReadGuard({ repositoryRoot, relPath, contractPath }) {
  const missingHint = `Escreva .harness/runtime/decision.json compacto, rode ${aegisCommand} apply e valide o contrato: ${buildContractSealFlow()}.`;
  const missingReason = 'Sem contrato ativo (contract.json/decision.json) nem --allow; escreva decision.json e rode apply, ou informe --allow antes de editar.';
  if (!contractPath) {
    return denyPath('CONTRACT_MISSING', relPath, missingReason, missingHint);
  }
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return denyPath('CONTRACT_MISSING', relPath, missingReason, missingHint);
  }
  if (contractRead.status === 'INVALID_JSON') {
    return denyPath(
      'CONTRACT_INVALID',
      relPath,
      'Contrato JSON inválido.',
      `Corrija decision.json/contract.json e valide o contrato: ${buildContractSealFlow({ reseal: true })}.`,
    );
  }
  if (contractRead.status !== 'OK' || !normalizeRepoRelativePath(repositoryRoot, contractPath)) {
    const mdOnly = contractRead.status === 'MD_ONLY';
    return denyPath(
      mdOnly ? 'CONTRACT_MD_ONLY' : 'CONTRACT_UNSAFE',
      relPath,
      mdOnly
        ? 'contract.md sem contract.json não é contrato (render somente leitura).'
        : 'Contrato inválido, symlink ou fora do repositório.',
      mdOnly
        ? 'Submeta um decision.json compacto via observe/act.'
        : 'Corrija .harness/runtime/contract.json (única fonte do contrato).',
    );
  }
  return null;
}

function evaluateContractScopeGuard({ repositoryRoot, relPath, contractPath, contractVerifiedPath, roots }) {
  const readFailure = evaluateContractReadGuard({ repositoryRoot, relPath, contractPath });
  if (readFailure) return readFailure;

  const stampPath = contractVerifiedPath ?? resolve(dirname(contractPath), 'contract-verified.json');
  const stampCheck = validateContractStamp({ repositoryRoot, contractPath, stampPath, sourceRoots: roots });
  if (!stampCheck.ok) {
    const { code, fixHint } = classifyStampFailure(stampCheck.code ?? null);
    return denyPath(code, relPath, stampCheck.reason, fixHint);
  }

  // Revalidação estrutural sem depender de números de linha (que podem deslocar durante a edição de src/)
  const structural = verifyContract({
    repositoryRoot,
    contractPath,
    sourceRoots: roots,
    skipFileLineChecks: true,
  });
  if (!structural.ok) {
    return denyPath(
      'CONTRACT_INVALID',
      relPath,
      `Contrato inválido: ${structural.errors[0]}`,
      `Corrija decision.json/contract.json e valide o contrato: ${buildContractSealFlow({ reseal: true })}.`,
    );
  }

  const { authorizedPaths } = structural;
  if (authorizedPaths.length === 0) {
    return denyPath(
      'CONTRACT_EMPTY_FILES',
      relPath,
      'Contrato não declara caminhos autorizados dentro da fronteira de produto.',
      `Liste os caminhos alvo em authorizedFiles do decision.json, rode ${aegisCommand} apply e valide o contrato: ${buildContractSealFlow({ reseal: true })}.`,
    );
  }
  if (!isPathCovered(relPath, authorizedPaths)) {
    return denyPath(
      'OUTSIDE_CONTRACT_SCOPE',
      relPath,
      `Arquivo fora dos caminhos autorizados no contrato (${authorizedPaths.join(', ')}).`,
      `Adicione \`${relPath}\` em authorizedFiles do decision.json, rode ${aegisCommand} apply e valide o contrato: ${buildContractSealFlow({ reseal: true })}.`,
    );
  }
  return allowPath('CONTRACT_AUTHORIZED', relPath, 'Autorizado via contrato validado (contract.json; contract.md é render somente leitura).');
}

function loadGuardBoundaries(repositoryRoot, sourceRoots, relPath) {
  try {
    return {
      roots: resolveSourceRoots(repositoryRoot, sourceRoots),
      protectedPaths: loadProjectConfig(repositoryRoot).protectedPaths,
      deny: null,
    };
  } catch (error) {
    if (error instanceof Error && error.message === 'unsafe_project_config_symlink') {
      return {
        roots: [],
        protectedPaths: [],
        deny: denyPath(
          'CONTRACT_UNSAFE',
          relPath,
          'Diretório .harness ou .harness/config/project.json inválido, symlink ou fora do repositório.',
          'Remova symlinks em .harness/ e restaure arquivos regulares válidos dentro do repositório.',
        ),
      };
    }
    throw error;
  }
}

/**
 * Avalia se um caminho pode ser editado pela IA em modo produto (para hooks de IDE).
 * Falha fechado (fail-closed): permite apenas
 *  - .harness/runtime/decision.json e contract.json (única autoria/fonte JSON;
 *    contract.md é render somente leitura)
 *  - arquivos dentro de src/ (ou AEGIS_SRC_DIRS) explicitamente cobertos por --allow ou
 *    por um contrato validado via aegis verify-contract (selo de digest válido + fronteira íntegra).
 * @param {{
 *   repositoryRoot: string,
 *   targetPath: string,
 *   contractPath: string,
 *   contractVerifiedPath?: string | null,
 *   allowPaths?: string[],
 *   sourceRoots?: string[] | null,
 * }} options
 */
export function evaluateGuardPath({
  repositoryRoot,
  targetPath,
  contractPath,
  contractVerifiedPath = null,
  allowPaths = [],
  sourceRoots = null,
}) {
  const relPath = normalizeRepoRelativePath(repositoryRoot, targetPath);
  if (!relPath) {
    return denyPath(
      'INVALID_OR_OUTSIDE_PATH',
      String(targetPath ?? ''),
      'Caminho fora do repositório, symlink ou inválido.',
      'Use um caminho relativo dentro do repositório sem symlinks ou travessia (..).',
    );
  }
  if (draftRuntimePaths.has(relPath)) {
    return allowPath('CONTRACT_DRAFT_ALLOWED', relPath, 'Contrato transitório do Aegis permitido.');
  }

  const boundaries = loadGuardBoundaries(repositoryRoot, sourceRoots, relPath);
  if (boundaries.deny) return boundaries.deny;
  const { roots, protectedPaths } = boundaries;
  if (!isEditableProductPath(relPath, roots, protectedPaths)) {
    return evaluateOutsideBoundaryDeny(relPath, roots, protectedPaths);
  }
  if (Array.isArray(allowPaths) && allowPaths.length > 0) {
    return evaluateAllowPathsGuard({ repositoryRoot, relPath, allowPaths, roots, protectedPaths });
  }
  return evaluateContractScopeGuard({ repositoryRoot, relPath, contractPath, contractVerifiedPath, roots });
}
