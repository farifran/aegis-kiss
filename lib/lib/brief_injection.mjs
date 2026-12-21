import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { resolveGitHeadSha } from './contract_verifier.mjs';
import { readSafeJson, readSafeUtf8Text, writeFileAtomicSafeSync } from './safe_fs.mjs';
import { hasDeclaredExclusion } from './source_evidence.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { inspectWorkspaceFreshness, normalizeRepoRelativePath, resolveRuntimePaths, resolveSourceRoots } from './workspace_observer.mjs';

const aegisCliPath = resolve(import.meta.dirname, '../aegis_cli.mjs');

// Roteamento conservador: demanda que nomeia caminho de arquivo existente a
// IDE resolve num grep — brief redundante. Exclusão declarada injeta mesmo
// assim, para a curadoria (excluídos marcados) valer.
function namesExistingFile(repoRoot, prompt) {
  for (const m of prompt.matchAll(/(?:^|[\s`'"(])(\.?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?=$|[\s`'"):,;!?])/gu)) {
    const token = m[1].replace(/[.,;:!?]+$/u, '').replace(/:L?\d+(?::\d+|-L?\d+)?$/u, '');
    if (!/\.[A-Za-z0-9]+$/u.test(token)) continue;
    const rel = normalizeRepoRelativePath(repoRoot, token);
    if (rel && existsSync(resolve(repoRoot, rel))) return true;
  }
  return false;
}

// Discovery sem turno do modelo: gera o brief antes do 1º turno para o
// adaptador da IDE injetar como contexto. Fail-open total — qualquer erro
// retorna null e nunca bloqueia a conversa. Compartilhado pelo hook
// UserPromptSubmit (.agents) e pelo plugin OpenCode (.opencode/plugins).
function shouldInject(repoRoot, prompt, paths) {
  if (prompt.length < 12 || prompt.startsWith('/') || prompt.includes('--skip-brief')) return false;
  // Contrato ativo é JSON (padrão) ou Markdown legado: nenhum dos dois injeta.
  if (existsSync(paths.contractJsonPath) || existsSync(paths.contractMdPath)) return false;
  return hasDeclaredExclusion(prompt) || !namesExistingFile(repoRoot, prompt);
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Dedupe só pula se TUDO ainda vale: mesmo prompt/HEAD, brief.md presente e
// legível, e snapshot de fonte idêntico ao da geração. Registro corrompido
// (JSON/UTF-8 inválido, forma errada, hash ausente) recupera regenerando e
// sobrescrevendo; UNSAFE/TOO_LARGE continua fail-closed (não sobrescreve).
function shouldSkipByDedupe(dedupePath, repoRoot, hash, paths) {
  const dedupe = readSafeJson(dedupePath, { repositoryRoot: repoRoot });
  if (dedupe.status === 'UNSAFE_PATH' || dedupe.status === 'TOO_LARGE') return true;
  if (dedupe.status !== 'OK' || !isPlainRecord(dedupe.value)) return false;
  if (dedupe.value.hash !== hash) return false;
  const briefRead = readSafeUtf8Text(paths.briefMdPath, { repositoryRoot: repoRoot });
  if (briefRead.status !== 'OK' || !briefRead.text?.trim()) return false;
  const snapshot = dedupe.value.sourceSnapshotDigest;
  if (typeof snapshot !== 'string' || snapshot.length === 0) return false;
  const freshness = inspectWorkspaceFreshness(repoRoot, snapshot, {
    sourceRoots: resolveSourceRoots(repoRoot),
  });
  return freshness.workspaceFreshness === 'MATCHES_BASELINE';
}

function readBriefSnapshotDigest(paths, repoRoot) {
  const meta = readSafeJson(paths.briefMetaPath, { repositoryRoot: repoRoot });
  const digest = meta.status === 'OK' && isPlainRecord(meta.value)
    ? meta.value.sourceSnapshotDigest : null;
  return typeof digest === 'string' && digest.length > 0 ? digest : null;
}

/**
 * Resolve o executável Node para subprocessos do harness.
 * Sob hosts compilados em Bun (ex.: binário `opencode`), `process.execPath` aponta
 * para o host e não para o `node`, então cai para `'node'` no PATH sanitizado.
 * @param {string} [execPath]
 * @param {Record<string, unknown>} [versions]
 * @returns {string}
 */
export function resolveNodeExecutable(execPath = process.execPath, versions = process.versions) {
  if (versions && typeof versions === 'object' && 'bun' in versions && versions['bun']) return 'node';
  const binName = typeof execPath === 'string' && execPath.length > 0 ? (execPath.split(/[/\\]/u).at(-1) ?? '') : '';
  if (/^node(?:\.exe)?$/iu.test(binName)) return execPath;
  return 'node';
}

export function injectBrief(repoRoot, rawPrompt) {
  try {
    const prompt = String(rawPrompt ?? '').trim();
    const paths = resolveRuntimePaths(repoRoot);
    if (!shouldInject(repoRoot, prompt, paths)) return null;
    const hash = createHash('sha256').update(`${prompt}\0${resolveGitHeadSha(repoRoot) ?? ''}`).digest('hex');
    const dedupePath = resolve(paths.runtimeDir, 'brief-injected.json');
    if (shouldSkipByDedupe(dedupePath, repoRoot, hash, paths)) return null;
    execFileSync(resolveNodeExecutable(), [aegisCliPath, 'brief', prompt], {
      cwd: repoRoot,
      env: buildSanitizedEnv({ AEGIS_ROOT: repoRoot, AEGIS_SRC_DIRS: resolveSourceRoots(repoRoot).join(',') }),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 25_000,
    });
    const briefRead = readSafeUtf8Text(paths.briefMdPath, { repositoryRoot: repoRoot });
    if (briefRead.status !== 'OK' || !briefRead.text?.trim()) return null;
    const sourceSnapshotDigest = readBriefSnapshotDigest(paths, repoRoot);
    writeFileAtomicSafeSync(dedupePath, `${JSON.stringify({ hash, sourceSnapshotDigest })}\n`, { repositoryRoot: repoRoot });
    return briefRead.text;
  } catch {
    return null;
  }
}
