import { existsSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { loadArchitectureRulesOrNull } from './architecture_rules.mjs';
import { verifyStagedCheckPass } from './check_stamp.mjs';
import { aegisCommand } from './command_name.mjs';
import { computeContractSemanticDigest } from './contract_json.mjs';
import {
  readContractVerificationStamp,
  readSafeContract,
  resolveGitHeadSha,
  validateContractStamp,
} from './contract_verifier.mjs';
import { detectorApiKeySetupHint, detectorWarnings, normalizeModelId } from './detector_preset.mjs';
import { runSafeGitCommand } from './git_tree.mjs';
import { evaluatePostCheckDiffReviewGate } from './hook_runtime.mjs';
import { inspectHarnessDiagnostics } from './project_onboarding.mjs';
import { defaultMaxDirtyDigestBytes, readSafeJson, readSafeUtf8Text, resolveSafePathInRoot } from './safe_fs.mjs';
import { defaultGitTimeoutMs } from './subprocess_env.mjs';
import { loadProjectConfig } from './workspace_observer.mjs';
import { typescriptResolvable } from './typescript_loader.mjs';
import { evaluateHumanSealTtyGate } from './human_seal.mjs';
import {
  classifyCommitLayer, isAgentsBlueprintDraft, isArchitectureDraft,
  MACHINE_LOCAL_GITIGNORE_LINES,
} from './commit_layers.mjs';

/**
 * @typedef {{
 *   id: string,
 *   status: 'pass' | 'warn' | 'fail',
 *   code: string,
 *   message: string,
 *   fixHint: string | null,
 * }} DoctorCheck
 */

/**
 * @param {{
 *   id: string,
 *   status: 'pass' | 'warn' | 'fail',
 *   code: string,
 *   message: string,
 *   fixHint?: string | null,
 * }} check
 * @returns {DoctorCheck}
 */
function makeCheck({ id, status, code, message, fixHint = null }) {
  return { id, status, code, message, fixHint };
}

/**
 * @param {string} nodeVersion
 * @returns {DoctorCheck}
 */
function checkNodeVersion(nodeVersion) {
  const major = Number.parseInt(String(nodeVersion ?? ''), 10);
  if (Number.isNaN(major) || major < 22) {
    return makeCheck({
      id: 'node_version',
      status: 'fail',
      code: 'DOCTOR_NODE_UNSUPPORTED',
      message: `Node ${nodeVersion || 'desconhecido'} abaixo do requisito >=22.`,
      fixHint: 'Atualize o Node.js para a versão >=22 antes de usar o Aegis.',
    });
  }
  return makeCheck({ id: 'node_version', status: 'pass', code: 'DOCTOR_NODE_OK', message: `Node ${nodeVersion} atende ao requisito >=22.` });
}

/**
 * @param {boolean} gitRepo
 * @returns {DoctorCheck}
 */
function checkGitRepo(gitRepo) {
  if (!gitRepo) {
    return makeCheck({
      id: 'git_repo',
      status: 'fail',
      code: 'DOCTOR_GIT_MISSING',
      message: 'Repositório Git não detectado.',
      fixHint: `Inicialize um repositório Git (git init) ou rode ${aegisCommand} check --skip-diff.`,
    });
  }
  return makeCheck({ id: 'git_repo', status: 'pass', code: 'DOCTOR_GIT_OK', message: 'Repositório Git válido.' });
}

/**
 * @param {unknown} roots
 * @returns {boolean}
 */
function hasValidSourceRootsList(roots) {
  return Array.isArray(roots)
    && roots.length > 0
    && roots.every((item) => typeof item === 'string' && item.trim().length > 0);
}

/**
 * @param {string} repositoryRoot
 * @param {string[]} sourceRoots
 * @param {string | null} configError
 * @returns {DoctorCheck}
 */
function checkProjectConfig(repositoryRoot, sourceRoots, configError) {
  if (configError) {
    return makeCheck({
      id: 'project_config',
      status: 'fail',
      code: 'DOCTOR_CONFIG_INVALID',
      message: `.harness/config/project.json inválido (${configError}).`,
      fixHint: `Corrija .harness/config/project.json ou rode ${aegisCommand} init --force.`,
    });
  }
  const configPath = resolve(repositoryRoot, '.harness/config/project.json');
  // Pré-init é warn, não fail: sem config, sourceRoots é só o padrão
  // detectado (ex.: src/ ainda inexistente num repo vazio) — quem resolve
  // é o init, e o doctor não pode reprovar o ambiente por isso.
  if (!existsSync(configPath)) {
    return makeCheck({
      id: 'project_config',
      status: 'warn',
      code: 'DOCTOR_CONFIG_MISSING',
      message: '.harness/config/project.json ausente (usando detecção padrão de raízes).',
      fixHint: `Rode ${aegisCommand} init --yes para fixar sourceRoots e comandos do projeto.`,
    });
  }
  const missingRoots = sourceRoots.filter((r) => !existsSync(resolve(repositoryRoot, r)));
  if (missingRoots.length > 0) {
    return makeCheck({
      id: 'project_config',
      status: 'fail',
      code: 'DOCTOR_SOURCE_ROOTS_MISSING',
      message: `Raiz(es) de produto ausente(s): ${missingRoots.join(', ')}.`,
      // init --yes não cria a raiz nem sobrescreve a config: não sugerir o loop.
      fixHint: 'Crie a(s) raiz(es) ausente(s) ou ajuste sourceRoots em .harness/config/project.json.',
    });
  }
  const readRes = readSafeJson(configPath, { repositoryRoot });
  const roots = readRes.status === 'OK' ? readRes.value?.sourceRoots : null;
  if (readRes.status !== 'OK' || !hasValidSourceRootsList(roots)) {
    return makeCheck({
      id: 'project_config',
      status: 'fail',
      code: 'DOCTOR_CONFIG_INVALID',
      message: '.harness/config/project.json inválido ou sem sourceRoots válido.',
      fixHint: `Corrija .harness/config/project.json ou rode ${aegisCommand} init --force.`,
    });
  }
  return makeCheck({ id: 'project_config', status: 'pass', code: 'DOCTOR_CONFIG_OK', message: `Configuração válida (sourceRoots: ${sourceRoots.join(', ')}).` });
}

/**
 * @param {string} repositoryRoot
 * @param {number} hardRuleCount
 * @returns {DoctorCheck}
 */
function checkArchitecture(repositoryRoot, hardRuleCount) {
  if (!existsSync(resolve(repositoryRoot, 'ARCHITECTURE.md'))) {
    return makeCheck({
      id: 'architecture',
      status: 'warn',
      code: 'DOCTOR_ARCHITECTURE_MISSING',
      message: 'ARCHITECTURE.md ausente.',
      fixHint: `Rode ${aegisCommand} init --yes ou crie ARCHITECTURE.md com as regras do projeto.`,
    });
  }
  if (loadArchitectureRulesOrNull(repositoryRoot) === null) {
    return makeCheck({
      id: 'architecture',
      status: 'fail',
      code: 'DOCTOR_ARCHITECTURE_INVALID',
      message: 'ARCHITECTURE.md inválido, symlink inseguro ou acima do limite seguro.',
      fixHint: 'Substitua ARCHITECTURE.md por um arquivo regular UTF-8 válido dentro do repositório.',
    });
  }
  const archText = readSafeUtf8Text(resolve(repositoryRoot, 'ARCHITECTURE.md'), { repositoryRoot });
  if (isArchitectureDraft(archText.text)) {
    return makeCheck({
      id: 'architecture', status: 'warn', code: 'DOCTOR_ARCHITECTURE_DRAFT',
      message: 'ARCHITECTURE.md é RASCUNHO gerado pelo init, ainda não aprovado pelo dono: as regras dele não são lei e não estão sendo cobradas.',
      fixHint: 'Revise/edite as regras, troque architecture-status=draft por architecture-status=approved no topo e só então commite a planta.',
    });
  }
  return makeCheck({ id: 'architecture', status: 'pass', code: 'DOCTOR_ARCHITECTURE_OK', message: `ARCHITECTURE.md válido (${hardRuleCount} regra(s) [hard]).` });
}

/**
 * Três camadas de commit: ferramenta (node_modules) e intimidade da
 * máquina (.harness/local*, runtime) fora sempre; planta em rascunho
 * aguardando o dono. Arquivo local já rastreado não sai com .gitignore:
 * precisa de git rm --cached.
 */
function checkCommitLayers(repositoryRoot, gitTimeoutMs) {
  const gitignore = readSafeUtf8Text(resolve(repositoryRoot, '.gitignore'), { repositoryRoot });
  const lines = gitignore.status === 'OK' && gitignore.text
    ? gitignore.text.split(/\r?\n/u).map((line) => line.trim()) : [];
  // Última regra exata vence: negação depois da linha reabre o arquivo.
  const covered = (wanted) => {
    let state = false;
    for (const line of lines) {
      if (line === wanted || line === wanted.replace(/\/$/u, '') || line === '.harness/' || line === '.harness') state = true;
      if (line === `!${wanted}` || line === `!${wanted.replace(/\/$/u, '')}`) state = false;
    }
    return state;
  };
  const missingIgnore = MACHINE_LOCAL_GITIGNORE_LINES.filter((line) => !covered(line));
  const agents = readSafeUtf8Text(resolve(repositoryRoot, 'AGENTS.md'), { repositoryRoot });
  const agentsDraft = isAgentsBlueprintDraft(agents.text);
  let trackedLocal = [];
  if (existsSync(resolve(repositoryRoot, '.git'))) {
    const res = runSafeGitCommand(
      ['ls-files', '--', 'node_modules', '.harness/runtime', '.harness/local.json', '.harness/local.env', '.harness/config/local.json'],
      { repositoryRoot, timeoutMs: gitTimeoutMs },
    );
    if (res.ok) {
      trackedLocal = res.output.split('\n').map((line) => line.trim()).filter(Boolean)
        .filter((rel) => ['tool', 'machine-local'].includes(classifyCommitLayer(rel)));
    }
  }
  if (trackedLocal.length > 0) {
    return makeCheck({
      id: 'commit_layers', status: 'fail', code: 'DOCTOR_COMMIT_LAYERS_TRACKED_LOCAL',
      message: `Ferramenta/intimidade da máquina rastreada no Git: ${trackedLocal.slice(0, 5).join(', ')}${trackedLocal.length > 5 ? ` (+${trackedLocal.length - 5})` : ''}. .gitignore não desrastreia arquivo já commitado.`,
      fixHint: 'Remova do índice sem apagar do disco: git rm -r --cached node_modules .harness/runtime .harness/local.json .harness/local.env .harness/config/local.json (só os que existirem) e commite essa remoção.',
    });
  }
  if (missingIgnore.length > 0) {
    return makeCheck({
      id: 'commit_layers', status: 'warn', code: 'DOCTOR_COMMIT_LAYERS_GITIGNORE',
      message: `Camada local sem cobertura completa no .gitignore (faltam: ${missingIgnore.join(', ')}): host/chave/estado desta máquina podem vazar num commit.`,
      fixHint: `Adicione ao .gitignore: ${missingIgnore.join(' ')} (e node_modules sem barra final em projeto Node); ou rode ${aegisCommand} init --yes.`,
    });
  }
  if (agentsDraft) {
    return makeCheck({
      id: 'commit_layers', status: 'warn', code: 'DOCTOR_COMMIT_LAYERS_BLUEPRINT_DRAFT',
      message: 'Bloco do Aegis no AGENTS.md ainda é RASCUNHO aguardando o dono: commit da planta só é sugerido após aprovação.',
      fixHint: 'Revise o bloco e troque blueprint-status=draft por blueprint-status=approved; depois commite AGENTS.md junto da planta aprovada.',
    });
  }
  return makeCheck({
    id: 'commit_layers', status: 'pass', code: 'DOCTOR_COMMIT_LAYERS_OK',
    message: 'Camadas de commit ok: node_modules (ferramenta) e .harness/local*/runtime (esta máquina) fora do Git; planta aprovada pode ser commitada.',
  });
}

/**
 * @param {string} text
 */
function inspectGitignoreLines(text) {
  let hasSlashNodeModules = false;
  let hasBareNodeModules = false;
  let hasRuntimeIgnore = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^(?:\*\*\/|\/)?node_modules\/$/u.test(line)) hasSlashNodeModules = true;
    if (/^(?:\*\*\/|\/)?node_modules$/u.test(line)) hasBareNodeModules = true;
    if (/^(?:\/)?\.harness(?:\/runtime)?\/?$/u.test(line)) hasRuntimeIgnore = true;
  }
  return { hasSlashNodeModules, hasBareNodeModules, hasRuntimeIgnore };
}

/**
 * @param {string} repositoryRoot
 * @param {boolean} hasNode
 * @returns {DoctorCheck}
 */
function checkGitignoreHygiene(repositoryRoot, hasNode) {
  const gitignorePath = resolve(repositoryRoot, '.gitignore');
  const readRes = readSafeUtf8Text(gitignorePath, { repositoryRoot });
  if (readRes.status === 'UNSAFE_PATH' || readRes.status === 'TOO_LARGE' || readRes.status === 'INVALID_UTF8') {
    return makeCheck({
      id: 'gitignore_hygiene',
      status: 'fail',
      code: 'DOCTOR_GITIGNORE_UNSAFE',
      message: '.gitignore inválido, symlink inseguro ou acima do limite seguro.',
      fixHint: 'Substitua .gitignore por um arquivo regular válido dentro do repositório.',
    });
  }
  if (readRes.status !== 'OK' || readRes.text === null) {
    return makeCheck({
      id: 'gitignore_hygiene',
      status: 'warn',
      code: 'DOCTOR_GITIGNORE_RUNTIME_MISSING',
      message: '.gitignore ausente: .harness/runtime/ pode ser rastreado por engano.',
      fixHint: "Crie .gitignore contendo '.harness/runtime/' e 'node_modules' (sem barra final).",
    });
  }
  const { hasSlashNodeModules, hasBareNodeModules, hasRuntimeIgnore } = inspectGitignoreLines(readRes.text);
  if (hasSlashNodeModules && !hasBareNodeModules) {
    return makeCheck({
      id: 'gitignore_hygiene',
      status: 'warn',
      code: 'DOCTOR_GITIGNORE_SYMLINK_HAZARD',
      message: ".gitignore usa 'node_modules/' com barra final; symlinks de node_modules vazam para o Git/treeSha.",
      fixHint: "Troque 'node_modules/' por 'node_modules' (sem barra final) no .gitignore.",
    });
  }
  if (!hasRuntimeIgnore) {
    return makeCheck({
      id: 'gitignore_hygiene',
      status: 'warn',
      code: 'DOCTOR_GITIGNORE_RUNTIME_MISSING',
      message: '.harness/runtime/ não encontrado no .gitignore.',
      fixHint: "Adicione '.harness/runtime/' ao .gitignore para manter artefatos efêmeros fora do Git.",
    });
  }
  if (hasNode && !hasBareNodeModules) {
    return makeCheck({
      id: 'gitignore_hygiene',
      status: 'warn',
      code: 'DOCTOR_GITIGNORE_NODE_MODULES_MISSING',
      message: "Projeto Node sem 'node_modules' no .gitignore; diretório ou symlink pode vazar para o Git/treeSha.",
      fixHint: "Adicione 'node_modules' (sem barra final) ao .gitignore.",
    });
  }
  return makeCheck({ id: 'gitignore_hygiene', status: 'pass', code: 'DOCTOR_GITIGNORE_OK', message: '.gitignore cobre .harness/runtime/ sem risco de symlink em node_modules.' });
}

const adapterTargetChecks = [
  {
    rel: '.opencode/plugins/aegis-brief.js',
    needle: 'node_modules/@farifran/aegis/.opencode/plugins/aegis-brief.mjs',
    target: 'node_modules/@farifran/aegis/.opencode/plugins/aegis-brief.mjs',
  },
  {
    rel: '.agents/aegis_hook.mjs',
    needle: 'node_modules/@farifran/aegis/.agents/aegis_hook.mjs',
    target: 'node_modules/@farifran/aegis/.agents/aegis_hook.mjs',
  },
  {
    rel: '.agents/hooks.json',
    needle: './aegis_hook.mjs',
    target: '.agents/aegis_hook.mjs',
  },
  {
    rel: '.claude/settings.json',
    needle: 'node_modules/@farifran/aegis/.agents/aegis_hook.mjs',
    target: 'node_modules/@farifran/aegis/.agents/aegis_hook.mjs',
  },
  {
    rel: '.cursor/hooks.json',
    needle: 'node_modules/@farifran/aegis/.agents/aegis_hook.mjs',
    target: 'node_modules/@farifran/aegis/.agents/aegis_hook.mjs',
  },
];

const knownAdapterPaths = [
  '.opencode/plugins/aegis-brief.js',
  '.agents/hooks.json',
  '.agents/aegis_hook.mjs',
  '.claude/settings.json',
  '.cursor/hooks.json',
];

const adapterSafetyPaths = [
  ...knownAdapterPaths,
  '.opencode/plugins/aegis-brief.mjs',
];

/**
 * @param {string} repositoryRoot
 * @returns {{ rel: string, reason: string } | null}
 */
function findUnsafeAdapter(repositoryRoot) {
  for (const rel of adapterSafetyPaths) {
    const abs = resolve(repositoryRoot, rel);
    const checked = resolveSafePathInRoot(abs, repositoryRoot);
    if (!checked.ok || !checked.canonicalPath) {
      return { rel, reason: checked.reason ?? 'unsafe_path' };
    }
    if (!existsSync(checked.canonicalPath)) continue;
    const readRes = readSafeUtf8Text(abs, { repositoryRoot });
    if (readRes.status === 'UNSAFE_PATH' || readRes.status === 'TOO_LARGE' || readRes.status === 'INVALID_UTF8') {
      return { rel, reason: readRes.status };
    }
  }
  return null;
}

/**
 * @param {string} repositoryRoot
 * @returns {{ rel: string, target: string } | null}
 */
function findBrokenAdapterTarget(repositoryRoot) {
  for (const { rel, needle, target } of adapterTargetChecks) {
    const abs = resolve(repositoryRoot, rel);
    if (!existsSync(abs)) continue;
    const readRes = readSafeUtf8Text(abs, { repositoryRoot });
    if (readRes.status !== 'OK' || !readRes.text?.includes(needle)) continue;
    if (!existsSync(resolve(repositoryRoot, target))) return { rel, target };
  }
  return null;
}

/**
 * @param {string} repositoryRoot
 * @param {string[]} updateRecommendations
 * @returns {DoctorCheck}
 */
function checkIdeAdapters(repositoryRoot, updateRecommendations) {
  const unsafe = findUnsafeAdapter(repositoryRoot);
  if (unsafe) {
    return makeCheck({
      id: 'ide_adapter',
      status: 'fail',
      code: 'DOCTOR_ADAPTER_UNSAFE',
      message: `Adaptador ${unsafe.rel} é symlink inseguro ou inválido (${unsafe.reason}).`,
      fixHint: `Substitua ${unsafe.rel} por um arquivo regular válido dentro do repositório.`,
    });
  }
  const hasLegacyMjs = existsSync(resolve(repositoryRoot, '.opencode/plugins/aegis-brief.mjs'));
  const hasModernJs = existsSync(resolve(repositoryRoot, '.opencode/plugins/aegis-brief.js'));
  if (hasLegacyMjs && !hasModernJs) {
    return makeCheck({
      id: 'ide_adapter',
      status: 'fail',
      code: 'OPENCODE_PLUGIN_LEGACY_EXTENSION',
      message: 'Plugin OpenCode em .opencode/plugins/aegis-brief.mjs é ignorado pelo OpenCode v2 (escaneia apenas *.js/*.ts).',
      fixHint: `Migre para .opencode/plugins/aegis-brief.js (ou rode ${aegisCommand} init --yes --ide opencode).`,
    });
  }
  const broken = findBrokenAdapterTarget(repositoryRoot);
  if (broken) {
    return makeCheck({
      id: 'ide_adapter',
      status: 'fail',
      code: 'DOCTOR_ADAPTER_BROKEN_TARGET',
      message: `Adaptador ${broken.rel} aponta para ${broken.target}, ausente no repositório.`,
      fixHint: 'Instale @farifran/aegis em node_modules ou restaure o arquivo referenciado pelo adaptador.',
    });
  }
  const stale = updateRecommendations.filter((rec) => rec.startsWith('Adaptador '));
  if (stale.length > 0) {
    return makeCheck({
      id: 'ide_adapter',
      status: 'warn',
      code: 'DOCTOR_ADAPTER_STALE',
      message: stale.join(' | '),
      fixHint: `Revise e atualize o adaptador da IDE (ou rode ${aegisCommand} init --yes --ide <nome>).`,
    });
  }
  const present = knownAdapterPaths.filter((rel) => existsSync(resolve(repositoryRoot, rel)));
  if (present.length > 0) {
    return makeCheck({
      id: 'ide_adapter',
      status: 'pass',
      code: 'DOCTOR_ADAPTER_OK',
      message: `Adaptador(es) de IDE íntegro(s): ${present.join(', ')} (CLI segue como bootstrap canônico).`,
    });
  }
  return makeCheck({
    id: 'ide_adapter',
    status: 'pass',
    code: 'DOCTOR_ADAPTER_OPTIONAL',
    message: `Nenhum adaptador de IDE instalado (opcional: ${aegisCommand} brief "<demanda>" é o bootstrap canônico).`,
  });
}

/**
 * @param {string} repositoryRoot
 * @returns {'missing' | 'symlink' | 'worktree' | 'dir'}
 */
function inspectGitDirKind(repositoryRoot) {
  try {
    const stat = lstatSync(resolve(repositoryRoot, '.git'));
    if (stat.isSymbolicLink()) return 'symlink';
    if (stat.isDirectory()) return 'dir';
    return 'worktree';
  } catch {
    return 'missing';
  }
}

/**
 * @param {string} hookText
 * @returns {DoctorCheck}
 */
function inspectPreCommitScript(hookText) {
  if (/\[\s*-f\s+['"]?\.harness\/runtime\/contract\.md['"]?\s*\]\s*&&/u.test(hookText)) {
    return makeCheck({
      id: 'git_pre_commit',
      status: 'fail',
      code: 'DOCTOR_PRECOMMIT_BUGGY_GUARD',
      message: ".git/hooks/pre-commit usa '[ -f .harness/runtime/contract.md ] && ...', que retorna exit 1 e aborta commits sem contrato.",
      fixHint: `Substitua por 'if [ -f .harness/runtime/contract.json ]; then exec ${aegisCommand} pre-commit; fi'.`,
    });
  }
  if (/\bverify-staged\b/u.test(hookText) && !/\bpre-commit\b/u.test(hookText) && !/\bif\s+\[\s*-f\b/u.test(hookText)) {
    return makeCheck({
      id: 'git_pre_commit',
      status: 'warn',
      code: 'DOCTOR_PRECOMMIT_UNCONDITIONAL',
      message: '.git/hooks/pre-commit chama verify-staged incondicionalmente e pode bloquear commits triviais (--allow).',
      fixHint: `Substitua por 'if [ -f .harness/runtime/contract.json ]; then exec ${aegisCommand} pre-commit; fi'.`,
    });
  }
  return makeCheck({ id: 'git_pre_commit', status: 'pass', code: 'DOCTOR_PRECOMMIT_OK', message: '.git/hooks/pre-commit configurado com guard seguro.' });
}

function missingPreCommitCheck() {
  return makeCheck({
    id: 'git_pre_commit',
    status: 'warn',
    code: 'DOCTOR_PRECOMMIT_MISSING',
    message: 'Git hook .git/hooks/pre-commit não instalado (opcional para prevenção local).',
    fixHint: `Rode ${aegisCommand} init --yes --git-hook para instalar o hook seguro (${aegisCommand} pre-commit).`,
  });
}

/**
 * @param {string} repositoryRoot
 * @returns {DoctorCheck}
 */
function checkPreCommitHook(repositoryRoot) {
  const gitKind = inspectGitDirKind(repositoryRoot);
  if (gitKind === 'symlink') {
    return makeCheck({
      id: 'git_pre_commit',
      status: 'fail',
      code: 'DOCTOR_PRECOMMIT_UNSAFE',
      message: '.git é um symlink inseguro; hook pre-commit não é confiável.',
      fixHint: 'Substitua .git por um repositório Git regular.',
    });
  }
  if (gitKind === 'worktree') {
    return makeCheck({
      id: 'git_pre_commit',
      status: 'warn',
      code: 'DOCTOR_PRECOMMIT_WORKTREE',
      message: 'Repositório em linked worktree (.git é arquivo): hooks locais residem no git-dir principal.',
      fixHint: 'Gerencie o hook pre-commit no repositório principal caso queira prevenção local neste worktree.',
    });
  }
  if (gitKind === 'missing') return missingPreCommitCheck();
  const hookPath = resolve(repositoryRoot, '.git/hooks/pre-commit');
  const checked = resolveSafePathInRoot(hookPath, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) {
    return makeCheck({
      id: 'git_pre_commit',
      status: 'fail',
      code: 'DOCTOR_PRECOMMIT_UNSAFE',
      message: '.git/hooks/pre-commit aponta para symlink ou caminho inseguro.',
      fixHint: 'Substitua .git/hooks/pre-commit por um arquivo regular seguro dentro do repositório.',
    });
  }
  if (!existsSync(checked.canonicalPath)) return missingPreCommitCheck();
  const readRes = readSafeUtf8Text(hookPath, { repositoryRoot });
  if (readRes.status !== 'OK' || readRes.text === null) {
    return makeCheck({
      id: 'git_pre_commit',
      status: 'fail',
      code: 'DOCTOR_PRECOMMIT_UNSAFE',
      message: '.git/hooks/pre-commit ilegível ou acima do limite seguro.',
      fixHint: 'Substitua .git/hooks/pre-commit por um script shell regular válido.',
    });
  }
  return inspectPreCommitScript(readRes.text);
}

/**
 * @param {string} repositoryRoot
 * @param {string[]} updateRecommendations
 * @returns {DoctorCheck}
 */
function checkAgentsMd(repositoryRoot, updateRecommendations) {
  const rec = updateRecommendations.find((item) => item.includes('AGENTS.md'));
  if (rec) {
    return makeCheck({
      id: 'agents_md',
      status: 'warn',
      code: 'DOCTOR_AGENTS_STALE',
      message: rec,
      fixHint: 'Atualize o bloco <!-- aegis:begin --> ... <!-- aegis:end --> em AGENTS.md.',
    });
  }
  // Sem recomendação não é prova de bloco presente: pré-init (e repo
  // vendorizado) as recomendações são suprimidas na origem. Só o repo do
  // próprio Aegis dispensa o bloco de consumidor; nos demais, ausência é warn.
  if (existsSync(resolve(repositoryRoot, 'lib/aegis_cli.mjs'))) {
    return makeCheck({ id: 'agents_md', status: 'pass', code: 'DOCTOR_AGENTS_OK', message: 'AGENTS.md do repo vendorizado do Aegis (sem bloco de consumidor).' });
  }
  const agents = readSafeUtf8Text(resolve(repositoryRoot, 'AGENTS.md'), { repositoryRoot });
  if (agents.status !== 'OK' || !agents.text?.includes('<!-- aegis:begin -->')) {
    return makeCheck({
      id: 'agents_md',
      status: 'warn',
      code: 'DOCTOR_AGENTS_MISSING',
      message: 'Bloco do Aegis ausente no AGENTS.md.',
      fixHint: `Rode ${aegisCommand} init --yes para adicioná-lo.`,
    });
  }
  return makeCheck({ id: 'agents_md', status: 'pass', code: 'DOCTOR_AGENTS_OK', message: 'AGENTS.md compatível com a versão atual do Aegis.' });
}

function detectorModelsInvalid(hunter) {
  if (!hunter.model || !hunter.robotModel) return true;
  return normalizeModelId(hunter.model) === normalizeModelId(hunter.robotModel);
}

/** @returns {{ hunter?: any, check: any }} */
function loadDetectorForDoctor(repositoryRoot) {
  try {
    const hunter = loadProjectConfig(repositoryRoot).ambiguityHunter;
    if (hunter?.error) {
      return { check: makeCheck({
        id: 'detector', status: 'fail', code: 'DOCTOR_DETECTOR_INVALID',
        message: `Detector com config inválida (${hunter.error}); ele falha aberto e não pergunta nada.`,
        fixHint: 'Corrija só o bloco ambiguityHunter em .harness/config/project.json (não use --force: ele sobrescreve config e ARCHITECTURE.md inteiros).',
      }) };
    }
    if (!hunter?.enabled) {
      return { check: makeCheck({
        id: 'detector', status: 'warn', code: 'DOCTOR_DETECTOR_OFF',
        message: 'Detector de ambiguidades desligado: regra escondida não é perguntada antes do selo.',
        fixHint: `Ligue com ${aegisCommand} init --detector <modelo> --robot <modelo> (preset OpenAI-compatível; chave só pelo nome da env).`,
      }) };
    }
    return { hunter, check: null };
  } catch (error) {
    return { check: makeCheck({
      id: 'detector', status: 'fail', code: 'DOCTOR_DETECTOR_INVALID',
      message: `Config do projeto inválida (${error instanceof Error ? error.message : String(error)}); Detector não avaliável.`,
      fixHint: 'Corrija .harness/config/project.json (JSON válido) antes de ligar o Detector.',
    }) };
  }
}

function detectorModelFailure(hunter, destino) {
  if (detectorModelsInvalid(hunter)) {
    return makeCheck({
      id: 'detector', status: 'fail', code: 'DOCTOR_DETECTOR_SAME_MODEL',
      message: `Detector sem modelo/robotModel distintos ${destino}: mesmo modelo compartilha o ponto cego.`,
      fixHint: 'Declare model e robotModel diferentes em ambiguityHunter.',
    });
  }
  if (hunter.preset || (Array.isArray(hunter.command) && hunter.command.length > 0)) return null;
  return makeCheck({
    id: 'detector', status: 'fail', code: 'DOCTOR_DETECTOR_NO_COMMAND',
    message: `Detector ${hunter.model} ligado sem preset nem comando: em runtime falha aberto e nunca pergunta.`,
    fixHint: `Declare o preset com ${aegisCommand} init --detector <modelo> --robot <modelo> ou o command do host.`,
  });
}

/**
 * Detector no doctor (auditoria de instalação): config ausente = ganho
 * desligado em silêncio; aqui vira warn com o comando que liga. Chave nunca
 * é lida além de existir/não existir na env nomeada.
 * @param {string} repositoryRoot
 * @param {NodeJS.ProcessEnv} env
 * @returns {DoctorCheck}
 */
function checkDetector(repositoryRoot, env) {
  const loaded = loadDetectorForDoctor(repositoryRoot);
  if (loaded.check) return loaded.check;
  const hunter = loaded.hunter;
  const destino = hunter.preset
    ? `via ${hunter.baseUrl} (chave da env ${hunter.apiKeyEnv})`
    : 'via comando do host declarado na config';
  const modelFailure = detectorModelFailure(hunter, destino);
  if (modelFailure) return modelFailure;
  const warnings = detectorWarnings(hunter);
  const keyMissing = Boolean(hunter.preset && hunter.apiKeyEnv && !env[String(hunter.apiKeyEnv)]);
  if (warnings.length > 0) {
    return makeCheck({
      id: 'detector', status: 'warn', code: 'DOCTOR_DETECTOR_WARN',
      message: `${warnings.join(' ')}${keyMissing ? ` Env ${hunter.apiKeyEnv} também não está definida.` : ''}`,
      fixHint: `Confirme destino/env; para código pessoal, modelo pago/local que não treina com requisições.${keyMissing ? ` ${detectorApiKeySetupHint(hunter.apiKeyEnv, aegisCommand)}` : ''}`,
    });
  }
  if (keyMissing) {
    return makeCheck({
      id: 'detector', status: 'warn', code: 'DOCTOR_DETECTOR_KEY_MISSING',
      message: `Detector ${hunter.model} configurado ${destino}, mas a env ${hunter.apiKeyEnv} não está definida neste ambiente.`,
      fixHint: detectorApiKeySetupHint(hunter.apiKeyEnv, aegisCommand),
    });
  }
  return makeCheck({
    id: 'detector', status: 'pass', code: 'DOCTOR_DETECTOR_OK',
    message: `Detector ${hunter.model} configurado ${destino} (robot ${hunter.robotModel}, máx. ${hunter.maxQuestions} pergunta(s); rede/modelo não testados).`,
  });
}

function astUnavailableCheck(diagnostics, effective) {
  if (effective.includes('python') && diagnostics.astAdapters?.python === false) {
    return makeCheck({
      id: 'ast_languages', status: 'warn', code: 'DOCTOR_AST_PYTHON_UNAVAILABLE',
      message: 'AST Python selecionado, mas python3 não respondeu à sonda.',
      fixHint: 'Instale python3 ou remova python de astLanguages.',
    });
  }
  if (effective.includes('typescript') && !typescriptResolvable()) {
    return makeCheck({
      id: 'ast_languages', status: 'warn', code: 'DOCTOR_AST_TYPESCRIPT_UNAVAILABLE',
      message: 'AST TypeScript/JavaScript selecionado, mas o pacote typescript não é resolvível.',
      fixHint: 'Instale as dependências do Aegis ou remova typescript de astLanguages.',
    });
  }
  return null;
}

/**
 * AST lazy por linguagem: selecionada na config (init detecta) ou automática
 * pela extensão presente. Fora da seleção não carrega TS nem sonda Python.
 * @param {any} diagnostics
 * @returns {DoctorCheck}
 */
function checkAstLanguages(diagnostics) {
  const info = diagnostics?.astLanguages;
  if (!info) {
    return makeCheck({
      id: 'ast_languages', status: 'warn', code: 'DOCTOR_AST_LANGUAGES_UNKNOWN',
      message: 'Linguagens AST não avaliáveis neste diagnóstico.',
      fixHint: `Rode ${aegisCommand} init --yes para detectar e gravar astLanguages.`,
    });
  }
  const { selected, detected, effective, error } = info;
  if (error) return makeCheck({ id: 'ast_languages', status: 'warn', code: 'DOCTOR_AST_LANGUAGES_ERROR',
    message: `Seleção de linguagens não avaliável (${error}); nenhum parser carrega até corrigir.`,
    fixHint: 'Corrija astLanguages em .harness/config/project.json (typescript/python) ou rode init --yes.' });
  const missing = detected.filter((lang) => !effective.includes(lang));
  const unavailable = astUnavailableCheck(diagnostics, effective);
  if (!missing.length && unavailable) return unavailable;
  if (missing.length > 0) {
    return makeCheck({
      id: 'ast_languages', status: 'warn', code: 'DOCTOR_AST_LANGUAGE_NOT_SELECTED',
      message: `AST selecionado [${effective.join(', ') || 'nenhuma'}], mas há código ${missing.join(', ')} nas raízes: essa linguagem fica degradada, sem carregar parser.`,
      fixHint: 'Adicione a linguagem a astLanguages em .harness/config/project.json se quiser AST nela.',
    });
  }
  return makeCheck({
    id: 'ast_languages', status: 'pass', code: 'DOCTOR_AST_LANGUAGES_OK',
    message: selected
      ? `AST só nas linguagens selecionadas [${effective.join(', ') || 'nenhuma'}] (detectado: ${detected.join(', ') || 'nenhuma'}); fora delas nenhum parser carrega/sonda.`
      : `AST automático pelas extensões presentes [${effective.join(', ') || 'nenhuma'}]; init grava astLanguages para fixar a seleção.`,
  });
}

/**
 * Selo é humano em terminal interativo; descobrir isso no meio do fluxo é
 * atrito medido. Doctor avisa já na instalação.
 * @param {boolean} isTty
 * @returns {DoctorCheck}
 */
function checkSealTty(isTty, env) {
  const gate = evaluateHumanSealTtyGate({
    env, stdinIsTTY: isTty, stdoutIsTTY: isTty, stderrIsTTY: isTty, emitJson: false,
  });
  if (!gate.ok) {
    return makeCheck({
      id: 'seal_tty', status: 'warn', code: 'DOCTOR_SEAL_TTY',
      message: `Selo humano não roda neste ambiente (${gate.code}): exige terminal interativo fora de sessão de agente.`,
      fixHint: `Na hora de selar, rode ${aegisCommand} verify-contract num terminal de verdade.`,
    });
  }
  return makeCheck({ id: 'seal_tty', status: 'pass', code: 'DOCTOR_SEAL_TTY_OK', message: 'Terminal interativo disponível para o selo humano.' });
}

/**
 * @param {number} failCount
 * @param {number} warnCount
 * @returns {'FAIL' | 'WARN' | 'OK'}
 */
function resolveDoctorStatus(failCount, warnCount) {
  if (failCount > 0) return 'FAIL';
  if (warnCount > 0) return 'WARN';
  return 'OK';
}

/**
 * @param {string} repositoryRoot
 * @param {{ nodeVersion: string, gitTimeoutMs: number }} options
 */
function inspectDiagnosticsSafe(repositoryRoot, { nodeVersion, gitTimeoutMs }) {
  try {
    return {
      diagnostics: inspectHarnessDiagnostics(repositoryRoot, { nodeVersion, gitTimeoutMs }),
      configError: null,
    };
  } catch (error) {
    return {
      diagnostics: null,
      configError: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * @param {string} repositoryRoot
 * @param {number} gitTimeoutMs
 * @returns {boolean}
 */
function isGitWorkTreeFallback(repositoryRoot, gitTimeoutMs) {
  const res = runSafeGitCommand(['rev-parse', '--is-inside-work-tree'], {
    repositoryRoot,
    timeoutMs: gitTimeoutMs,
  });
  return res.ok && res.output.trim() === 'true';
}

/**
 * Executa diagnóstico somente-leitura e determinístico do ambiente Aegis (`aegis doctor`).
 * Nunca grava arquivos nem roda `git add -A` / `git write-tree`.
 * @param {string} repositoryRoot
 * @param {{ nodeVersion?: string, gitTimeoutMs?: number, env?: NodeJS.ProcessEnv, isTty?: boolean }} [options]
 */
export function runHarnessDoctor(repositoryRoot, {
  nodeVersion = process.versions.node,
  gitTimeoutMs = defaultGitTimeoutMs,
  env = process.env,
  isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY),
} = {}) {
  // Hook lido antes de qualquer subprocesso git: ambientes com wrapper de git
  // podem mover .git/hooks ao primeiro comando git, e o doctor (somente-leitura)
  // não pode perder justamente o hook que veio diagnosticar.
  const preCommitCheck = checkPreCommitHook(repositoryRoot);
  const { diagnostics, configError } = inspectDiagnosticsSafe(repositoryRoot, { nodeVersion, gitTimeoutMs });
  const gitRepo = diagnostics ? diagnostics.gitRepo : isGitWorkTreeFallback(repositoryRoot, gitTimeoutMs);
  const sourceRoots = diagnostics ? diagnostics.sourceRoots : [];
  const hardRuleCount = diagnostics ? diagnostics.hardRules.length : 0;
  const updateRecommendations = diagnostics ? diagnostics.updateRecommendations : [];
  const hasNode = diagnostics
    ? diagnostics.ecosystems.includes('node')
    : existsSync(resolve(repositoryRoot, 'package.json'));

  const checks = [
    checkNodeVersion(nodeVersion),
    checkGitRepo(gitRepo),
    checkProjectConfig(repositoryRoot, sourceRoots, configError),
    checkArchitecture(repositoryRoot, hardRuleCount),
    checkGitignoreHygiene(repositoryRoot, hasNode),
    checkCommitLayers(repositoryRoot, gitTimeoutMs),
    checkIdeAdapters(repositoryRoot, updateRecommendations),
    preCommitCheck,
    checkAgentsMd(repositoryRoot, updateRecommendations),
    checkDetector(repositoryRoot, env),
    checkAstLanguages(diagnostics),
    checkSealTty(isTty, env),
  ];
  const failCount = checks.filter((c) => c.status === 'fail').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const passCount = checks.length - failCount - warnCount;
  const status = resolveDoctorStatus(failCount, warnCount);
  return {
    schema: 'aegis.doctor.v1',
    ok: failCount === 0,
    status,
    summary: { pass: passCount, warn: warnCount, fail: failCount, total: checks.length },
    checks,
    diagnostics,
  };
}

/**
 * Formata o relatório do `aegis doctor` em texto compacto para terminal.
 * @param {ReturnType<typeof runHarnessDoctor>} report
 */
export function formatDoctorReport(report) {
  const { pass, warn, fail } = report.summary;
  const lines = [`[AEGIS][DOCTOR] ${report.status} (${pass} pass, ${warn} warn, ${fail} fail)`];
  for (const item of report.checks) {
    lines.push(`- [${item.status.toUpperCase()}] ${item.id} [${item.code}] — ${item.message}`);
    if (item.fixHint) lines.push(`  Ação: ${item.fixHint}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Classifica o contrato como residual de commit anterior SOMENTE se existir
 * selo (`contract-verified.json`) correspondente ao digest semântico atual com
 * `baseCommitSha !== HEAD`. Rascunhos novos ou alterados sem selo nunca são pulados.
 * @param {{ repositoryRoot: string, contractData: string, contractVerifiedPath: string }} options
 */
function detectResidualContract({ repositoryRoot, contractData, contractVerifiedPath }) {
  const currentHead = resolveGitHeadSha(repositoryRoot);
  if (!currentHead) return null;
  const seal = readContractVerificationStamp(contractVerifiedPath, { repositoryRoot });
  if (!seal || !seal.baseCommitSha || seal.baseCommitSha === currentHead) return null;
  const currentDigest = computeContractSemanticDigest(contractData);
  const sealDigest = seal.contractSemanticDigest ?? null;
  if (!sealDigest || sealDigest !== currentDigest) return null;
  return { previousSha: seal.baseCommitSha, currentHead };
}

/**
 * Gate seguro para `.git/hooks/pre-commit`:
 * - sem `contract.json` (e sem render órfão) -> libera (exit 0) para não quebrar commits triviais/`--allow`;
 * - contrato residual selado de commit anterior -> libera (exit 0) com aviso;
 * - `contract.md` sem `contract.json`, symlink/inseguro ou rascunho ativo não selado -> bloqueia (exit 1);
 * - contrato ativo selado -> delega para `verifyStagedCheckPass`.
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   contractVerifiedPath: string,
 *   briefMetaPath?: string | null,
 *   stampPath: string,
 *   maxDirtyBytes?: number,
 * }} options
 */
export function evaluatePreCommitGate({
  repositoryRoot,
  contractPath,
  contractVerifiedPath,
  stampPath,
  maxDirtyBytes = defaultMaxDirtyDigestBytes,
}) {
  const checked = resolveSafePathInRoot(contractPath, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) {
    return {
      ok: false,
      skipped: false,
      code: 'PRECOMMIT_CONTRACT_UNSAFE',
      reason: 'Contrato .harness/runtime/contract.json é symlink ou caminho inseguro.',
      fixHint: `Remova o symlink inseguro com ${aegisCommand} clean antes de commitar.`,
    };
  }
  const jsonSiblingPath = contractPath.replace(/\.md$/u, '.json');
  if (!existsSync(checked.canonicalPath) && !existsSync(jsonSiblingPath)) {
    return {
      ok: true,
      skipped: true,
      code: 'PRECOMMIT_NO_CONTRACT',
      reason: 'Nenhum contrato ativo (contract.json); commit liberado (pre-commit é prevenção local).',
      fixHint: null,
    };
  }
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status !== 'OK' || contractRead.text === null) {
    return {
      ok: false,
      skipped: false,
      code: 'PRECOMMIT_CONTRACT_UNSAFE',
      reason: contractRead.status === 'MD_ONLY'
        ? 'contract.md sem contract.json não é contrato (render somente leitura); submeta um decision.json via observe/act ou limpe o runtime.'
        : `Contrato .harness/runtime/contract.json ilegível ou inseguro (${contractRead.status}).`,
      fixHint: `Corrija o contrato ou limpe o runtime com ${aegisCommand} clean.`,
    };
  }
  const residual = detectResidualContract({
    repositoryRoot,
    contractData: contractRead.data,
    contractVerifiedPath,
  });
  if (residual) {
    return {
      ok: true,
      skipped: true,
      code: 'PRECOMMIT_RESIDUAL_CONTRACT',
      reason: `Contrato residual de commit anterior (${residual.previousSha.slice(0, 12)} != HEAD ${residual.currentHead.slice(0, 12)}); commit liberado. Rode ${aegisCommand} clean para limpar .harness/runtime/.`,
      fixHint: null,
    };
  }
  const stampCheck = validateContractStamp({ repositoryRoot, contractPath, stampPath: contractVerifiedPath });
  if (!stampCheck.ok) {
    return {
      ok: false,
      skipped: false,
      code: 'PRECOMMIT_UNSEALED_CONTRACT',
      reason: `Contrato ativo não selado ou defasado: ${stampCheck.reason}`,
      fixHint: `Sele o contrato no terminal com ${aegisCommand} verify-contract ou rode ${aegisCommand} clean se estiver em um commit trivial --allow.`,
    };
  }
  const staged = verifyStagedCheckPass({
    repositoryRoot,
    contractPath,
    contractVerifiedPath,
    stampPath,
    maxDirtyBytes,
  });
  return applyDiffReviewGate(staged, { repositoryRoot, contractPath, contractVerifiedPath });
}

/**
 * @param {{ ok: boolean, code: string, reason: string, fixHint: string | null }} staged
 * @param {{ repositoryRoot: string, contractPath: string, contractVerifiedPath: string }} options
 */
function applyDiffReviewGate(staged, { repositoryRoot, contractPath, contractVerifiedPath }) {
  if (!staged.ok) return { ...staged, skipped: false };
  const diffReview = evaluatePostCheckDiffReviewGate({ repositoryRoot, contractPath, contractVerifiedPath });
  if (diffReview.ok) return { ...staged, skipped: false };
  return {
    ok: false,
    skipped: false,
    code: diffReview.code ?? 'DIFF_REVIEW_REQUIRED',
    reason: diffReview.reason ?? 'Auditoria S4.2 do diff obrigatória para contrato de risco alto.',
    fixHint: diffReview.fixHint,
  };
}

/**
 * Formata a saída CLI de `aegis pre-commit`.
 * @param {{ ok: boolean, skipped?: boolean, code: string, reason: string, fixHint: string | null }} result
 */
export function formatPreCommitReport(result) {
  if (result.ok) {
    const tag = result.skipped ? 'SKIP' : 'PASS';
    return `[AEGIS][PRE-COMMIT] ${tag} [${result.code}] — ${result.reason}\n`;
  }
  const hint = result.fixHint ? `\n  Ação: ${result.fixHint}` : '';
  return `[AEGIS][PRE-COMMIT] FAIL [${result.code}] — ${result.reason}${hint}\n`;
}
