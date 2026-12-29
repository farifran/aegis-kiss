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
function injectionGate(prompt, paths) {
  if (prompt.length < 12 || prompt.startsWith('/') || prompt.includes('--skip-brief')) return false;
  // Contrato ativo é só o JSON; contract.md sozinho é render, não suprime.
  return !existsSync(paths.contractJsonPath);
}

function shouldInject(repoRoot, prompt, paths) {
  if (!injectionGate(prompt, paths)) return false;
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
  // Envelope-only (demanda nomeia arquivo): sem brief para conferir; mesmo
  // prompt+HEAD já injetado não duplica entre adaptadores do host.
  if (dedupe.value.envelopeOnly === true) return true;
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

function prepareInjection(repoRoot, rawPrompt, mode = 'brief') {
  const prompt = String(rawPrompt ?? '').trim();
  const paths = resolveRuntimePaths(repoRoot);
  // E2/C2: brief é redundante quando a demanda nomeia arquivo existente, mas
  // o envelope (observe+start) continua poupando 2 turnos — injeta só ele.
  const envelopeOnly = mode === 'envelope'
    && !hasDeclaredExclusion(prompt) && namesExistingFile(repoRoot, prompt);
  if (mode === 'envelope' ? !injectionGate(prompt, paths) : !shouldInject(repoRoot, prompt, paths)) return null;
  const hash = createHash('sha256').update(`${prompt}\0${resolveGitHeadSha(repoRoot) ?? ''}`).digest('hex');
  const dedupePath = resolve(paths.runtimeDir, 'brief-injected.json');
  if (shouldSkipByDedupe(dedupePath, repoRoot, hash, paths)) return null;
  return { prompt, paths, hash, dedupePath, envelopeOnly };
}

/** @param {string} repoRoot @param {string[]} args @param {any} [input] */
function runAegisCli(repoRoot, args, input = null) {
  return execFileSync(resolveNodeExecutable(), [aegisCliPath, ...args], {
    cwd: repoRoot,
    env: buildSanitizedEnv({ AEGIS_ROOT: repoRoot, AEGIS_SRC_DIRS: resolveSourceRoots(repoRoot).join(',') }),
    encoding: 'utf8',
    input: input === null ? undefined : JSON.stringify(input),
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 25_000,
  });
}

function finishInjection(repoRoot, prepared) {
  const briefRead = readSafeUtf8Text(prepared.paths.briefMdPath, { repositoryRoot: repoRoot });
  if (briefRead.status !== 'OK' || !briefRead.text?.trim()) return null;
  const sourceSnapshotDigest = readBriefSnapshotDigest(prepared.paths, repoRoot);
  writeFileAtomicSafeSync(prepared.dedupePath, `${JSON.stringify({ hash: prepared.hash, sourceSnapshotDigest })}\n`, { repositoryRoot: repoRoot });
  return briefRead.text;
}

export function injectBrief(repoRoot, rawPrompt) {
  try {
    const prepared = prepareInjection(repoRoot, rawPrompt);
    if (!prepared) return null;
    runAegisCli(repoRoot, ['brief', prepared.prompt]);
    return finishInjection(repoRoot, prepared);
  } catch {
    return null;
  }
}

// Pré-injeção de envelope: o host executa observe+start antes do 1º turno
// e injeta brief + envelope vigente (submit_decision). O modelo pula duas
// chamadas de governança (observe e start). Fail-open: qualquer falha cai
// para o brief puro; nunca bloqueia a conversa.
const ENVELOPE_MARKER = '[AEGIS_ENVELOPE]';

/** Texto de pré-injeção: brief (quando há) + envelope vigente p/ o 1º turno. */
export function preinjectedEnvelopeText(briefText, envelope) {
  const instruction = 'Envelope Aegis pré-injetado pelo host (observe+start já executados): execute action.id com esta revision via ferramenta aegis_act ou `echo \'{"action":"<id>","revision":"<revision>","payload":{...}}\' | ./aegis act`, sem observe/start. Payload segue action.template/inputSchema.';
  const head = briefText ? `${briefText}\n\n` : '';
  return `${head}${instruction}\n${ENVELOPE_MARKER} ${JSON.stringify(envelope)}`;
}
function resolvePreinjectedEnvelope(repoRoot, prepared) {
  let envelope = JSON.parse(runAegisCli(repoRoot, ['observe']));
  if (envelope?.action?.id === 'start') {
    return JSON.parse(runAegisCli(repoRoot, ['act'], {
      action: 'start', revision: envelope.revision, payload: { demand: prepared.prompt },
    }));
  }
  // Brief de demanda anterior não serve a esta: regenera (erro do brief
  // cai no fallback e não injeta) e re-observe o envelope vigente.
  const existing = readSafeUtf8Text(prepared.paths.briefMdPath, { repositoryRoot: repoRoot });
  if (existing.status !== 'OK' || !existing.text?.includes(prepared.prompt)) {
    runAegisCli(repoRoot, ['brief', prepared.prompt]);
    envelope = JSON.parse(runAegisCli(repoRoot, ['observe']));
  }
  return envelope;
}

export function injectEnvelope(repoRoot, rawPrompt) {
  try {
    const prepared = prepareInjection(repoRoot, rawPrompt, 'envelope');
    if (!prepared) return null;
    const envelope = resolvePreinjectedEnvelope(repoRoot, prepared);
    if (envelope?.protocol !== 'aegis.protocol.v2' || !envelope.action?.id || envelope.actor !== 'model') {
      if (prepared.envelopeOnly) return null;
      runAegisCli(repoRoot, ['brief', prepared.prompt]);
      return finishInjection(repoRoot, prepared);
    }
    if (prepared.envelopeOnly) {
      writeFileAtomicSafeSync(prepared.dedupePath,
        `${JSON.stringify({ hash: prepared.hash, envelopeOnly: true })}\n`,
        { repositoryRoot: repoRoot });
      return preinjectedEnvelopeText(null, envelope);
    }
    const briefText = finishInjection(repoRoot, prepared);
    return briefText ? preinjectedEnvelopeText(briefText, envelope) : null;
  } catch {
    return injectBrief(repoRoot, rawPrompt);
  }
}
