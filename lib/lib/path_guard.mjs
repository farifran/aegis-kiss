import { dirname, resolve } from 'node:path';
import {
  readSafeContractText,
  validateContractStamp,
  verifyContractMarkdown,
} from './contract_verifier.mjs';
import {
  hasSymlinkComponent,
  isEditableProductPath,
  isInsideProductRoots,
  isPathCovered,
  isProductTestPath,
  isProtectedPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveSourceRoots,
} from './workspace_observer.mjs';

export {
  hasSymlinkComponent,
  isEditableProductPath,
  isInsideProductRoots,
  isPathCovered,
  isProductTestPath,
  isProtectedPath,
  normalizeRepoRelativePath,
};

function classifyStampFailure(reason) {
  const text = String(reason ?? '');
  if (/selo ausente/iu.test(text)) {
    return {
      code: 'CONTRACT_UNSEALED',
      fixHint: 'Valide com ./aegis verify-contract --dry-run, rode a auditoria S4.1, registre ./aegis record-review PASS e peça ao humano para selar no terminal com ./aegis verify-contract.',
    };
  }
  if (/alterado após validação|Raízes de produto mudaram/iu.test(text)) {
    return {
      code: 'CONTRACT_STAMP_STALE',
      fixHint: 'Valide o contrato atualizado com ./aegis verify-contract --dry-run, rode a auditoria S4.1, registre ./aegis record-review PASS e peça ao humano para re-selar com ./aegis verify-contract.',
    };
  }
  if (/ancestral de HEAD|baseCommitSha inválido/iu.test(text)) {
    return {
      code: 'CONTRACT_BASE_COMMIT_MISMATCH',
      fixHint: 'Rode ./aegis brief novamente, rode a auditoria S4.1, registre ./aegis record-review PASS e peça ao humano para re-selar com ./aegis verify-contract.',
    };
  }
  return {
    code: 'CONTRACT_STAMP_INVALID',
    fixHint: 'Rode a auditoria S4.1, registre ./aegis record-review PASS e peça ao humano para re-selar .harness/runtime/contract.md com ./aegis verify-contract.',
  };
}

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
    : `Fora da fronteira de produto (${roots.join(', ')}/): IA só pode editar código em ${roots.join(', ')}/.`;
  const fixHint = protectedHit
    ? 'Não edite arquivos protegidos; proponha alternativa nos arquivos editáveis ou peça exceção humana.'
    : `Restrinja edições a ${roots.join(', ')}/ ou peça ao humano para rodar ./aegis clean fora do ciclo de contrato.`;
  return denyPath(code, relPath, reason, fixHint);
}

function evaluateAllowPathsGuard({ repositoryRoot, relPath, allowPaths, roots, protectedPaths }) {
  const normalizedAllow = [];
  for (const raw of allowPaths) {
    const normalized = normalizeRepoRelativePath(repositoryRoot, raw);
    if (!normalized || !isEditableProductPath(normalized, roots, protectedPaths) || roots.includes(normalized)) {
      return denyPath(
        'INVALID_ALLOW_PATH',
        relPath,
        `--allow inválido fora da fronteira (${roots.join(', ')}/): ${raw}`,
        `Informe em --allow apenas arquivos editáveis dentro de ${roots.join(', ')}/.`,
      );
    }
    normalizedAllow.push(normalized);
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
  const missingHint = 'Crie .harness/runtime/contract.md, rode ./aegis verify-contract --dry-run, rode a auditoria S4.1, registre ./aegis record-review PASS e peça ao humano para selar com ./aegis verify-contract.';
  const missingReason = 'Sem contract.md ativo nem --allow; crie .harness/runtime/contract.md ou informe --allow antes de editar.';
  if (!contractPath) {
    return denyPath('CONTRACT_MISSING', relPath, missingReason, missingHint);
  }
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return denyPath('CONTRACT_MISSING', relPath, missingReason, missingHint);
  }
  if (contractRead.status !== 'OK' || !normalizeRepoRelativePath(repositoryRoot, contractPath)) {
    return denyPath(
      'CONTRACT_UNSAFE',
      relPath,
      'contract.md inválido, symlink ou fora do repositório.',
      'Substitua .harness/runtime/contract.md por um arquivo regular válido dentro do repositório.',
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
    const { code, fixHint } = classifyStampFailure(stampCheck.reason);
    return denyPath(code, relPath, stampCheck.reason, fixHint);
  }

  // Revalidação estrutural sem depender de números de linha (que podem deslocar durante a edição de src/)
  const structural = verifyContractMarkdown({
    repositoryRoot,
    contractPath,
    sourceRoots: roots,
    skipFileLineChecks: true,
  });
  if (!structural.ok) {
    return denyPath(
      'CONTRACT_INVALID',
      relPath,
      `contract.md inválido: ${structural.errors[0]}`,
      'Corrija .harness/runtime/contract.md, rode ./aegis verify-contract --dry-run, rode a auditoria S4.1, registre ./aegis record-review PASS e peça ao humano para re-selar.',
    );
  }

  const { authorizedPaths } = structural;
  if (authorizedPaths.length === 0) {
    return denyPath(
      'CONTRACT_EMPTY_FILES',
      relPath,
      'contract.md não declara caminhos autorizados dentro da fronteira de produto.',
      'Liste os caminhos alvo na seção Arquivos de .harness/runtime/contract.md, rode a auditoria S4.1, registre ./aegis record-review PASS e peça ao humano para re-selar.',
    );
  }
  if (!isPathCovered(relPath, authorizedPaths)) {
    return denyPath(
      'OUTSIDE_CONTRACT_SCOPE',
      relPath,
      `Arquivo fora dos caminhos autorizados em contract.md (${authorizedPaths.join(', ')}).`,
      `Adicione \`${relPath}\` em ## Arquivos de .harness/runtime/contract.md, rode ./aegis verify-contract --dry-run, rode a auditoria S4.1, registre ./aegis record-review PASS e peça ao humano para re-selar.`,
    );
  }
  return allowPath('CONTRACT_AUTHORIZED', relPath, 'Autorizado via contract.md validado.');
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
 *  - .harness/runtime/contract.md (para redigir o contrato)
 *  - arquivos dentro de src/ (ou AEGIS_SRC_DIRS) explicitamente cobertos por --allow ou
 *    por um contract.md validado via ./aegis verify-contract (selo de digest válido + fronteira íntegra).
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
  if (relPath === '.harness/runtime/contract.md') {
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
