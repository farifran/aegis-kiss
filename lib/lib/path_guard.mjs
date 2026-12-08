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
      fixHint: 'Valide com ./aegis verify-contract --dry-run e peça ao humano para selar no terminal com ./aegis verify-contract.',
    };
  }
  if (/alterado após validação|Raízes de produto mudaram/iu.test(text)) {
    return {
      code: 'CONTRACT_STAMP_STALE',
      fixHint: 'Valide o contrato atualizado com ./aegis verify-contract --dry-run e peça ao humano para re-selar com ./aegis verify-contract.',
    };
  }
  if (/ancestral de HEAD|baseCommitSha inválido/iu.test(text)) {
    return {
      code: 'CONTRACT_BASE_COMMIT_MISMATCH',
      fixHint: 'Rode ./aegis brief novamente e peça ao humano para re-selar com ./aegis verify-contract.',
    };
  }
  return {
    code: 'CONTRACT_STAMP_INVALID',
    fixHint: 'Peça ao humano para re-selar .harness/runtime/contract.md com ./aegis verify-contract.',
  };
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
    return {
      allowed: false,
      code: 'INVALID_OR_OUTSIDE_PATH',
      path: String(targetPath ?? ''),
      reason: 'Caminho fora do repositório, symlink ou inválido.',
      fixHint: 'Use um caminho relativo dentro do repositório sem symlinks ou travessia (..).',
    };
  }

  if (relPath === '.harness/runtime/contract.md') {
    return {
      allowed: true,
      code: 'CONTRACT_DRAFT_ALLOWED',
      path: relPath,
      reason: 'Contrato transitório do Aegis permitido.',
      fixHint: null,
    };
  }

  const roots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const protectedPaths = loadProjectConfig(repositoryRoot).protectedPaths;
  if (!isEditableProductPath(relPath, roots, protectedPaths)) {
    const protectedHit = isProtectedPath(relPath, protectedPaths);
    return {
      allowed: false,
      code: protectedHit ? 'PROTECTED_PATH' : 'OUTSIDE_PRODUCT_ROOT',
      path: relPath,
      reason: protectedHit
        ? `Arquivo protegido na fronteira do projeto: ${relPath} (não editável pela IA sem exceção humana).`
        : `Fora da fronteira de produto (${roots.join(', ')}/): IA só pode editar código em ${roots.join(', ')}/.`,
      fixHint: protectedHit
        ? 'Não edite arquivos protegidos; proponha alternativa nos arquivos editáveis ou peça exceção humana.'
        : `Restrinja edições a ${roots.join(', ')}/ ou peça ao humano para rodar ./aegis clean fora do ciclo de contrato.`,
    };
  }

  if (Array.isArray(allowPaths) && allowPaths.length > 0) {
    const normalizedAllow = [];
    for (const raw of allowPaths) {
      const normalized = normalizeRepoRelativePath(repositoryRoot, raw);
      if (!normalized || !isEditableProductPath(normalized, roots, protectedPaths) || roots.includes(normalized)) {
        return {
          allowed: false,
          code: 'INVALID_ALLOW_PATH',
          path: relPath,
          reason: `--allow inválido fora da fronteira (${roots.join(', ')}/): ${raw}`,
          fixHint: `Informe em --allow apenas arquivos editáveis dentro de ${roots.join(', ')}/.`,
        };
      }
      normalizedAllow.push(normalized);
    }
    if (!isPathCovered(relPath, normalizedAllow)) {
      return {
        allowed: false,
        code: 'OUTSIDE_ALLOW_LIST',
        path: relPath,
        reason: `Arquivo fora da lista --allow (${normalizedAllow.join(', ')}).`,
        fixHint: 'Edite apenas os caminhos informados em --allow ou atualize a lista --allow.',
      };
    }
    return {
      allowed: true,
      code: 'ALLOW_LIST_MATCH',
      path: relPath,
      reason: 'Autorizado via --allow.',
      fixHint: null,
    };
  }

  if (!contractPath) {
    return {
      allowed: false,
      code: 'CONTRACT_MISSING',
      path: relPath,
      reason: 'Sem contract.md ativo nem --allow; crie .harness/runtime/contract.md ou informe --allow antes de editar.',
      fixHint: 'Crie .harness/runtime/contract.md, rode ./aegis verify-contract --dry-run e peça ao humano para selar com ./aegis verify-contract.',
    };
  }

  const contractRead = readSafeContractText(contractPath);
  if (contractRead.status === 'MISSING') {
    return {
      allowed: false,
      code: 'CONTRACT_MISSING',
      path: relPath,
      reason: 'Sem contract.md ativo nem --allow; crie .harness/runtime/contract.md ou informe --allow antes de editar.',
      fixHint: 'Crie .harness/runtime/contract.md, rode ./aegis verify-contract --dry-run e peça ao humano para selar com ./aegis verify-contract.',
    };
  }
  if (contractRead.status !== 'OK' || !normalizeRepoRelativePath(repositoryRoot, contractPath)) {
    return {
      allowed: false,
      code: 'CONTRACT_UNSAFE',
      path: relPath,
      reason: 'contract.md inválido, symlink ou fora do repositório.',
      fixHint: 'Substitua .harness/runtime/contract.md por um arquivo regular válido dentro do repositório.',
    };
  }

  const stampPath = contractVerifiedPath ?? resolve(dirname(contractPath), 'contract-verified.json');
  const stampCheck = validateContractStamp({
    repositoryRoot,
    contractPath,
    stampPath,
    sourceRoots: roots,
  });
  if (!stampCheck.ok) {
    const { code, fixHint } = classifyStampFailure(stampCheck.reason);
    return {
      allowed: false,
      code,
      path: relPath,
      reason: stampCheck.reason,
      fixHint,
    };
  }

  // Revalidação estrutural sem depender de números de linha (que podem deslocar durante a edição de src/)
  const structural = verifyContractMarkdown({
    repositoryRoot,
    contractPath,
    sourceRoots: roots,
    skipFileLineChecks: true,
  });
  if (!structural.ok) {
    return {
      allowed: false,
      code: 'CONTRACT_INVALID',
      path: relPath,
      reason: `contract.md inválido: ${structural.errors[0]}`,
      fixHint: 'Corrija .harness/runtime/contract.md, rode ./aegis verify-contract --dry-run e peça ao humano para re-selar.',
    };
  }

  const { authorizedPaths } = structural;
  if (authorizedPaths.length === 0) {
    return {
      allowed: false,
      code: 'CONTRACT_EMPTY_FILES',
      path: relPath,
      reason: 'contract.md não declara caminhos autorizados dentro da fronteira de produto.',
      fixHint: 'Liste os caminhos alvo na seção Arquivos de .harness/runtime/contract.md e peça ao humano para re-selar.',
    };
  }
  if (!isPathCovered(relPath, authorizedPaths)) {
    return {
      allowed: false,
      code: 'OUTSIDE_CONTRACT_SCOPE',
      path: relPath,
      reason: `Arquivo fora dos caminhos autorizados em contract.md (${authorizedPaths.join(', ')}).`,
      fixHint: `Adicione \`${relPath}\` em ## Arquivos de .harness/runtime/contract.md, rode ./aegis verify-contract --dry-run e peça ao humano para re-selar.`,
    };
  }

  return {
    allowed: true,
    code: 'CONTRACT_AUTHORIZED',
    path: relPath,
    reason: 'Autorizado via contract.md validado.',
    fixHint: null,
  };
}
