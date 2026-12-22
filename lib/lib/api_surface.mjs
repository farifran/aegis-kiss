import { resolve } from 'node:path';
import { executableCodeExtensionPattern } from './ast_adapters.mjs';
import { compareCodeUnits } from './canonical_json.mjs';
import {
  evaluateEffectiveContractRisk,
  readSafeContract,
  validateContractStamp,
} from './contract_verifier.mjs';
import { runGitCommand } from './review_delta.mjs';
import { readSafeUtf8Text } from './safe_fs.mjs';
import { isProductTestPath } from './workspace_observer.mjs';
import { extractFileSymbols } from './workspace_skeleton.mjs';

const acknowledgedApiBreakPattern = /^\s*[-*]?\s*(?:Quebra\s+API|Remove\s+export)\s*:\s*`?([A-Za-z0-9_./#$@-]+)`?\s*[:—-]\s*\S/iu;

function resolveExportedSymbolKind(sym, localKinds) {
  const isLocalNamedReexport = typeof sym.signature === 'string'
    && sym.signature.startsWith('export {')
    && !sym.signature.includes(' from ');
  if (isLocalNamedReexport && localKinds.has(sym.name)) {
    return localKinds.get(sym.name);
  }
  return sym.kind;
}

function buildLocalKindsMap(symbols) {
  const localKinds = new Map();
  for (const sym of symbols) {
    if (!sym.exported && typeof sym.name === 'string' && !localKinds.has(sym.name)) {
      localKinds.set(sym.name, sym.kind);
    }
  }
  return localKinds;
}

/**
 * Extrai a superfície pública determinística de exports de um arquivo de código via AST.
 * Reusa `extractFileSymbols` (sem parser paralelo).
 * @param {string} relPath
 * @param {string} sourceText
 * @param {Record<string, unknown>} [options]
 * @returns {Array<{ name: string, kind: string, signature: string }>}
 */
export function extractPublicApiSurface(relPath, sourceText, options = {}) {
  if (typeof sourceText !== 'string' || sourceText.trim().length === 0) return [];
  const symbols = extractFileSymbols(relPath, sourceText, options);
  const localKinds = buildLocalKindsMap(symbols);
  const byName = new Map();
  for (const sym of symbols) {
    if (!sym.exported || typeof sym.name !== 'string' || !sym.name || byName.has(sym.name)) continue;
    byName.set(sym.name, { name: sym.name, kind: resolveExportedSymbolKind(sym, localKinds), signature: sym.signature ?? '' });
  }
  return [...byName.values()].sort((a, b) => compareCodeUnits(a.name, b.name));
}

/**
 * Compara a superfície pública de exports entre `before` e `after` para um arquivo.
 * @param {{
 *   file: string,
 *   beforeExports: Array<{ name: string, kind: string, signature: string }>,
 *   afterExports: Array<{ name: string, kind: string, signature: string }>,
 * }} params
 */
export function diffPublicApiSurface({ file, beforeExports, afterExports }) {
  const beforeMap = new Map(beforeExports.map((item) => [item.name, item]));
  const afterMap = new Map(afterExports.map((item) => [item.name, item]));
  const added = [];
  const removed = [];
  const kindChanged = [];

  for (const after of afterExports) {
    const before = beforeMap.get(after.name);
    if (!before) {
      added.push({ file, name: after.name, kind: after.kind, signature: after.signature });
    } else if (before.kind !== after.kind) {
      kindChanged.push({ file, name: after.name, beforeKind: before.kind, afterKind: after.kind });
    }
  }
  for (const before of beforeExports) {
    if (!afterMap.has(before.name)) {
      removed.push({ file, name: before.name, kind: before.kind, signature: before.signature });
    }
  }

  return {
    added: added.sort((a, b) => compareCodeUnits(a.name, b.name)),
    removed: removed.sort((a, b) => compareCodeUnits(a.name, b.name)),
    kindChanged: kindChanged.sort((a, b) => compareCodeUnits(a.name, b.name)),
  };
}

/**
 * Extrai símbolos explicitamente reconhecidos como quebra intencional nas
 * `decisions` do contrato JSON: `Quebra API: <simbolo>: <motivo>` ou
 * `Remove export: <simbolo>: <motivo>`. Aceita `<simbolo>` ou `<arquivo>#<simbolo>`.
 * @param {string[] | null | undefined} decisions
 * @returns {string[]}
 */
export function extractAcknowledgedApiBreaks(decisions) {
  if (!Array.isArray(decisions)) return [];
  const acknowledged = new Set();
  for (const line of decisions) {
    if (typeof line !== 'string') continue;
    const match = line.match(acknowledgedApiBreakPattern);
    if (match?.[1]) acknowledged.add(match[1].trim());
  }
  return [...acknowledged].sort(compareCodeUnits);
}

function defaultReadFileAtGitRef(repositoryRoot, ref, relPath) {
  const res = runGitCommand(['show', '--end-of-options', `${ref}:${relPath}`], repositoryRoot, { trimOutput: false });
  return res.ok ? res.output : null;
}

function defaultReadWorkingFile(repositoryRoot, relPath) {
  const res = readSafeUtf8Text(resolve(repositoryRoot, relPath), { repositoryRoot });
  return res.status === 'OK' ? res.text : null;
}

function compareApiEntries(a, b) {
  return compareCodeUnits(a.file, b.file) || compareCodeUnits(a.name, b.name);
}

function isBreakAcknowledged(item, ackSet) {
  return ackSet.has(item.name) || ackSet.has(`${item.file}#${item.name}`);
}

function collectEligibleApiFiles(changedFiles) {
  const seen = new Set();
  for (const raw of Array.isArray(changedFiles) ? changedFiles : []) {
    if (typeof raw !== 'string') continue;
    const rel = raw.replaceAll('\\', '/').replace(/^\.\//u, '');
    if (!rel || isProductTestPath(rel) || !executableCodeExtensionPattern.test(rel)) continue;
    seen.add(rel);
  }
  return [...seen].sort(compareCodeUnits);
}

function partitionBreakingChanges(removed, kindChanged, acknowledgedSymbols) {
  const ackSet = new Set(Array.isArray(acknowledgedSymbols) ? acknowledgedSymbols : []);
  const candidates = [
    ...removed.map((item) => ({
      code: 'EXPORT_REMOVED',
      file: item.file,
      name: item.name,
      kind: item.kind,
    })),
    ...kindChanged.map((item) => ({
      code: 'EXPORT_KIND_CHANGED',
      file: item.file,
      name: item.name,
      beforeKind: item.beforeKind,
      afterKind: item.afterKind,
    })),
  ].sort(compareApiEntries);

  const breaking = [];
  const acknowledged = [];
  for (const item of candidates) {
    if (isBreakAcknowledged(item, ackSet)) acknowledged.push(item);
    else breaking.push(item);
  }
  return { breaking, acknowledged };
}

function createApiSurfaceReaders({ repositoryRoot, headRef, readFileAtRef, readWorkingFile }) {
  const readAtRef = readFileAtRef ?? ((ref, relPath) => defaultReadFileAtGitRef(repositoryRoot, ref, relPath));
  const useHeadRef = typeof headRef === 'string' && headRef.trim().length > 0;
  const readCurrent = (relPath) => {
    if (useHeadRef) return readAtRef(headRef, relPath);
    return readWorkingFile ? readWorkingFile(relPath) : defaultReadWorkingFile(repositoryRoot, relPath);
  };
  return { readAtRef, readCurrent };
}

function collectApiSurfaceChanges({ eligibleFiles, baseCommitSha, readAtRef, readCurrent }) {
  let filesAnalyzed = 0;
  const added = [];
  const removed = [];
  const kindChanged = [];
  for (const relPath of eligibleFiles) {
    const beforeText = readAtRef(baseCommitSha, relPath);
    const afterText = readCurrent(relPath);
    if (beforeText === null && afterText === null) continue;
    filesAnalyzed += 1;
    const diff = diffPublicApiSurface({
      file: relPath,
      beforeExports: beforeText === null ? [] : extractPublicApiSurface(relPath, beforeText),
      afterExports: afterText === null ? [] : extractPublicApiSurface(relPath, afterText),
    });
    added.push(...diff.added);
    removed.push(...diff.removed);
    kindChanged.push(...diff.kindChanged);
  }
  added.sort(compareApiEntries);
  removed.sort(compareApiEntries);
  kindChanged.sort(compareApiEntries);
  return { filesAnalyzed, added, removed, kindChanged };
}

/**
 * Avalia o diff determinístico de superfície pública de exports entre `baseCommitSha`
 * e o estado atual (`headRef` ou working tree).
 * @param {{
 *   repositoryRoot: string,
 *   baseCommitSha: string | null | undefined,
 *   headRef?: string | null,
 *   changedFiles: string[],
 *   acknowledgedSymbols?: string[],
 *   readFileAtRef?: ((ref: string, relPath: string) => string | null) | null,
 *   readWorkingFile?: ((relPath: string) => string | null) | null,
 * }} options
 */
export function evaluateApiSurfaceDiff({
  repositoryRoot,
  baseCommitSha,
  headRef = null,
  changedFiles = [],
  acknowledgedSymbols = [],
  readFileAtRef = null,
  readWorkingFile = null,
}) {
  const empty = { filesAnalyzed: 0, added: [], removed: [], kindChanged: [], acknowledged: [], breaking: [], ok: true };
  if (typeof baseCommitSha !== 'string' || baseCommitSha.trim().length === 0) return empty;
  const eligibleFiles = collectEligibleApiFiles(changedFiles);
  if (eligibleFiles.length === 0) return empty;

  const { readAtRef, readCurrent } = createApiSurfaceReaders({
    repositoryRoot, headRef, readFileAtRef, readWorkingFile,
  });
  const { filesAnalyzed, added, removed, kindChanged } = collectApiSurfaceChanges({
    eligibleFiles, baseCommitSha, readAtRef, readCurrent,
  });
  const { breaking, acknowledged } = partitionBreakingChanges(removed, kindChanged, acknowledgedSymbols);
  return { filesAnalyzed, added, removed, kindChanged, acknowledged, breaking, ok: breaking.length === 0 };
}

function formatBreakingChangeDetail(item) {
  if (item.code === 'EXPORT_KIND_CHANGED') {
    return `${item.file}: export '${item.name}' mudou de ${item.beforeKind} para ${item.afterKind} (EXPORT_KIND_CHANGED)`;
  }
  return `${item.file}: export '${item.name}' (${item.kind}) removido (EXPORT_REMOVED)`;
}

function loadContractDataForRisk(repositoryRoot, contractPath, contractData) {
  if (contractData && typeof contractData === 'object') return contractData;
  if (!contractPath) return null;
  const read = readSafeContract(contractPath, { repositoryRoot });
  return read.status === 'OK' ? read.data : null;
}

function resolveContractRiskContext({ repositoryRoot, contractPath, contractData, effectiveRisk, ci, allowPaths }) {
  // D1: os dados do contrato são carregados também em CI/--allow para honrar
  // os reconhecimentos 'Quebra API:'; só o risco/bloqueio é que não se aplica.
  const resolvedData = loadContractDataForRisk(repositoryRoot, contractPath, contractData);
  if (ci || (Array.isArray(allowPaths) && allowPaths.length > 0)) {
    return { data: resolvedData, risk: effectiveRisk ?? 'normal' };
  }
  if (effectiveRisk === 'high' || effectiveRisk === 'normal') {
    return { data: resolvedData, risk: effectiveRisk };
  }
  if (!resolvedData) return { data: null, risk: 'normal' };
  const stampPath = resolve(repositoryRoot, '.harness/runtime/contract-verified.json');
  const stamp = contractPath ? validateContractStamp({ repositoryRoot, contractPath, stampPath }) : { ok: false, risk: 'normal' };
  const inferred = evaluateEffectiveContractRisk({ data: resolvedData, repositoryRoot }).risk;
  return { data: resolvedData, risk: stamp.ok && stamp.risk === 'high' ? 'high' : inferred };
}

/**
 * Monta o estágio de gate de superfície de API para o `runProductCheck`.
 * - Risco efetivo `high` (não-CI): fail-closed com `API_SURFACE_BREAKING_CHANGE`.
 * - Risco `normal` ou `--ci`: aviso explícito + metadados sem falso bloqueio.
 * @param {{
 *   repositoryRoot: string,
 *   baseCommitSha: string | null | undefined,
 *   headRef?: string | null,
 *   changedProductFiles: string[],
 *   contractPath?: string | null,
 *   contractData?: any,
 *   effectiveRisk?: 'normal' | 'high' | null,
 *   ci?: boolean,
 *   allowPaths?: string[],
 * }} options
 */
export function buildApiSurfaceStage({
  repositoryRoot,
  baseCommitSha,
  headRef = null,
  changedProductFiles = [],
  contractPath = null,
  contractData = null,
  effectiveRisk = null,
  ci = false,
  allowPaths = [],
}) {
  const { data, risk } = resolveContractRiskContext({
    repositoryRoot, contractPath, contractData, effectiveRisk, ci, allowPaths,
  });
  const acknowledgedSymbols = extractAcknowledgedApiBreaks(data?.decisions);
  const apiSurface = evaluateApiSurfaceDiff({
    repositoryRoot,
    baseCommitSha,
    headRef,
    changedFiles: changedProductFiles,
    acknowledgedSymbols,
  });
  if (apiSurface.breaking.length === 0) {
    return { stage: null, warning: null, apiSurface };
  }
  const details = apiSurface.breaking.map(formatBreakingChangeDetail);
  return buildBreakingApiSurfaceResult({ apiSurface, details, ci, risk });
}

function buildBreakingApiSurfaceResult({ apiSurface, details, ci, risk }) {
  if (!ci && risk === 'high') {
    return {
      stage: {
        name: 'api_surface',
        ok: false,
        failCode: 'API_SURFACE_BREAKING_CHANGE',
        summary: `${apiSurface.breaking.length} quebra(s) de superfície pública de API sem reconhecimento`,
        fixHint: "Restaure os exports removidos/alterados ou documente 'Quebra API: <simbolo>: <motivo>' em decisions do decision JSON e peça ao humano para re-selar.",
        details,
      },
      warning: null,
      apiSurface,
    };
  }
  const modeLabel = ci ? 'modo --ci' : 'risco normal';
  return {
    stage: null,
    warning: `API surface (${modeLabel}): ${apiSurface.breaking.length} quebra(s) de export detectada(s) sem bloqueio (${details.join('; ')}). Sob risco alto, documente 'Quebra API: <simbolo>: <motivo>' em decisions.`,
    apiSurface,
  };
}
