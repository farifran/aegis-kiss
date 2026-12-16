import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { resolveGitHeadSha } from './contract_verifier.mjs';
import { hasDeclaredExclusion } from './source_evidence.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { normalizeRepoRelativePath, resolveRuntimePaths, resolveSourceRoots } from './workspace_observer.mjs';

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
  if (existsSync(paths.contractMdPath)) return false;
  return hasDeclaredExclusion(prompt) || !namesExistingFile(repoRoot, prompt);
}

export function injectBrief(repoRoot, rawPrompt) {
  try {
    const prompt = String(rawPrompt ?? '').trim();
    const paths = resolveRuntimePaths(repoRoot);
    if (!shouldInject(repoRoot, prompt, paths)) return null;
    const hash = createHash('sha256').update(`${prompt}\0${resolveGitHeadSha(repoRoot) ?? ''}`).digest('hex');
    const dedupePath = resolve(paths.runtimeDir, 'brief-injected.json');
    try {
      if (JSON.parse(readFileSync(dedupePath, 'utf8'))?.hash === hash) return null;
    } catch { /* sem registro anterior */ }
    execFileSync(process.execPath, [aegisCliPath, 'brief', prompt], {
      cwd: repoRoot,
      env: buildSanitizedEnv({ AEGIS_ROOT: repoRoot, AEGIS_SRC_DIRS: resolveSourceRoots(repoRoot).join(',') }),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 25_000,
    });
    const brief = readFileSync(paths.briefMdPath, 'utf8');
    if (!brief.trim()) return null;
    mkdirSync(paths.runtimeDir, { recursive: true });
    writeFileSync(dedupePath, `${JSON.stringify({ hash })}\n`);
    return brief;
  } catch {
    return null;
  }
}
