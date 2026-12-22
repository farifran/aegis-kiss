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

// --- Contrato API/UI além de nome/kind -------------------------------------
// Assinatura AST já extraída (workspace_skeleton) é parseada de forma
// limitada: membros de interface/type-objeto (Props), parâmetros/retorno de
// função, membros de enum/classe e literais de union. Só mudanças
// mecanicamente quebráveis viram candidato a quebra; valor de const, nome de
// parâmetro (posicional) e formatação não são julgados. Assinatura truncada
// (teto do extrator) degrada sem inventar quebra. Python/Go/Rust fora desta
// fatia (frentes próprias), sem parser paralelo de linguagem.
const signatureTruncationLength = 4096;
const contractKinds = new Set(['FUNCTION', 'INTERFACE', 'TYPE_ALIAS', 'ENUM', 'CLASS']);

function normalizeContractText(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim().replace(/;$/u, '').trim();
}

function trackSplitDepth(state, text, index) {
  const ch = text[index];
  if ('([{'.includes(ch)) state.depth += 1;
  else if (')]}'.includes(ch)) state.depth = Math.max(0, state.depth - 1);
  else if (ch === '<' && state.depth === 0 && /[A-Za-z0-9_$>\]]/u.test(text[index - 1] ?? '')) state.angle += 1;
  else if (ch === '>' && state.angle > 0 && text[index - 1] !== '=') state.angle -= 1;
  return state.depth === 0 && state.angle === 0;
}

function splitTopLevel(text, separators) {
  const parts = [];
  const state = { depth: 0, angle: 0 };
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const topLevel = trackSplitDepth(state, text, i);
    if (topLevel && separators.includes(text[i])) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// Ordem de union não é contrato: `string | number` == `number | string`.
function normalizeTypeText(text) {
  const normalized = normalizeContractText(text);
  const parts = splitTopLevel(normalized, ['|']).map((part) => part.trim()).filter(Boolean);
  return parts.length > 1 ? parts.sort(compareCodeUnits).join(' | ') : normalized;
}

function findMatchingParen(text, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseParam(rawParam) {
  const text = rawParam.trim();
  if (!text) return null;
  const rest = text.startsWith('...');
  const body = rest ? text.slice(3).trim() : text;
  const nameMatch = body.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(\?)?/u);
  const name = nameMatch ? nameMatch[1] : normalizeContractText(body.split(/[:=]/u)[0]);
  // Default de topo torna opcional; `?` antes de `:` idem. Destructuring
  // ({a}: Props) compara por posição/tipo, nunca pelo padrão interno.
  const topLevel = splitTopLevel(body, ['=']);
  const hasDefault = topLevel.length > 1;
  const head = topLevel[0];
  const colonIndex = head.indexOf(':');
  const type = colonIndex >= 0 ? normalizeTypeText(head.slice(colonIndex + 1)) : null;
  const optional = rest || hasDefault || Boolean(nameMatch?.[2]) || /[?]\s*$/u.test(head.slice(0, colonIndex >= 0 ? colonIndex : head.length).trim());
  return { name, optional, type };
}

function parseFunctionContract(signature) {
  const openIndex = signature.indexOf('(');
  if (openIndex < 0) {
    const single = signature.match(/=\s*(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*([^=]+?))?\s*=>/u);
    if (!single) return null;
    return { params: [{ name: single[1], optional: false, type: null }], returnType: single[2] ? normalizeContractText(single[2]) : null };
  }
  const closeIndex = findMatchingParen(signature, openIndex);
  if (closeIndex < 0) return null;
  const paramsText = signature.slice(openIndex + 1, closeIndex);
  const params = paramsText.trim() === '' ? [] : splitTopLevel(paramsText, [',']).map(parseParam).filter(Boolean);
  const tail = signature.slice(closeIndex + 1).replace(/=>\s*$/u, '').trim();
  const returnType = tail.startsWith(':') ? normalizeTypeText(tail.slice(1)) : null;
  return { params, returnType };
}

const memberStartPattern = /^(?:readonly\s+|public\s+|private\s+|protected\s+|static\s+|abstract\s+|async\s+|get\s+|set\s+)*(?:'[^']+'|"[^"]+"|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\?|\(|:|<)/u;

function parseMember(rawMember) {
  const text = normalizeContractText(rawMember);
  if (!text || text.startsWith('[')) return null;
  const match = text.match(/^(?:readonly\s+|public\s+|private\s+|protected\s+|static\s+|abstract\s+|async\s+|get\s+|set\s+)*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][A-Za-z0-9_$]*))(\?)?\s*(.*)$/u);
  if (!match) return null;
  const name = match[1] ?? match[2] ?? match[3];
  const rest = (match[5] ?? '').trim();
  if (!rest.startsWith(':') && !rest.startsWith('(') && !rest.startsWith('<')) return null;
  return { name, optional: Boolean(match[4]), type: normalizeTypeText(rest.replace(/^:/u, '')) };
}

function parseMembersBody(body) {
  const chunks = [];
  for (const part of splitTopLevel(body, [';', ',', '\n'])) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (memberStartPattern.test(trimmed) || chunks.length === 0) chunks.push(trimmed);
    else chunks[chunks.length - 1] = `${chunks[chunks.length - 1]} ${trimmed}`;
  }
  const members = [];
  const seen = new Set();
  for (const chunk of chunks) {
    const member = parseMember(chunk);
    if (member && !seen.has(member.name)) {
      seen.add(member.name);
      members.push(member);
    }
  }
  return members;
}

function parseObjectContract(signature, isClass = false) {
  const openIndex = signature.indexOf('{');
  const closeIndex = signature.lastIndexOf('}');
  if (openIndex < 0 || closeIndex <= openIndex) return null;
  const heritage = normalizeContractText(signature.slice(0, openIndex).replace(/^export\s+(?:default\s+)?(?:interface|class)\s+[A-Za-z_$][A-Za-z0-9_$]*(?:<[^>]*>)?/u, ''));
  return { members: parseMembersBody(signature.slice(openIndex + 1, closeIndex)), heritage: heritage || null, ...(isClass ? { class: true } : {}) };
}

function parseTypeAliasContract(signature) {
  const eqIndex = signature.indexOf('=');
  if (eqIndex < 0) return null;
  const rhs = signature.slice(eqIndex + 1).trim();
  if (rhs.startsWith('{')) return parseObjectContract(rhs);
  const unionParts = splitTopLevel(rhs, ['|']).map(normalizeContractText).filter(Boolean);
  if (unionParts.length > 1) return { union: unionParts };
  return { target: normalizeTypeText(rhs) };
}

function parseEnumContract(signature) {
  const openIndex = signature.indexOf('{');
  const closeIndex = signature.lastIndexOf('}');
  if (openIndex < 0 || closeIndex <= openIndex) return null;
  const members = splitTopLevel(signature.slice(openIndex + 1, closeIndex), [','])
    .map((part) => part.trim().match(/^(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][A-Za-z0-9_$]*))/u))
    .filter(Boolean)
    .map((match) => ({ name: match[1] ?? match[2] ?? match[3], optional: false, type: null }));
  return { members, enum: true };
}

/**
 * Contrato mecânico de um export a partir da assinatura AST.
 * @param {string} kind
 * @param {string} signature
 * @returns {any | null} null = não julgável nesta fatia (sem inventar quebra)
 */
export function parseExportContract(kind, signature) {
  if (!contractKinds.has(kind) || typeof signature !== 'string') return null;
  const text = signature.trim();
  if (!text || text.length >= signatureTruncationLength || text.startsWith('export {')) return null;
  if (kind === 'FUNCTION') return parseFunctionContract(text);
  if (kind === 'INTERFACE' || kind === 'CLASS') return parseObjectContract(text, kind === 'CLASS');
  if (kind === 'TYPE_ALIAS') return parseTypeAliasContract(text);
  return parseEnumContract(text);
}

function diffParams(beforeParams, afterParams, changes) {
  if (afterParams.length < beforeParams.length) changes.add('PARAM_REMOVED');
  beforeParams.forEach((before, index) => {
    const after = afterParams[index];
    if (!after) return;
    if (!after.optional && before.optional) changes.add('PARAM_BECAME_REQUIRED');
    if (before.type && after.type && before.type !== after.type) changes.add('PARAM_TYPE_CHANGED');
  });
  afterParams.slice(beforeParams.length).forEach((after) => {
    if (!after.optional) changes.add('REQUIRED_PARAM_ADDED');
  });
}

function diffExistingMembers(before, after, changes) {
  const afterByName = new Map(after.members.map((member) => [member.name, member]));
  for (const member of before.members) {
    const next = afterByName.get(member.name);
    if (!next) {
      changes.add(before.enum ? 'ENUM_MEMBER_REMOVED' : 'MEMBER_REMOVED');
      continue;
    }
    if (!next.optional && member.optional) changes.add('MEMBER_BECAME_REQUIRED');
    if (member.type && next.type && member.type !== next.type) changes.add('MEMBER_TYPE_CHANGED');
  }
}

function diffMembers(before, after, changes) {
  diffExistingMembers(before, after, changes);
  // Membro requerido novo só quebra quem constrói o objeto (Props/options);
  // em classe/enum, adicionar membro é aditivo.
  if (!before.enum && !before.class) {
    const beforeNames = new Set(before.members.map((member) => member.name));
    for (const member of after.members) {
      if (!beforeNames.has(member.name) && !member.optional) changes.add('REQUIRED_MEMBER_ADDED');
    }
  }
  if (before.heritage && before.heritage !== after.heritage) changes.add('HERITAGE_CHANGED');
}

function diffUnionAndTarget(beforeContract, afterContract, changes) {
  if (Array.isArray(beforeContract.union) && Array.isArray(afterContract.union)) {
    const afterUnion = new Set(afterContract.union);
    if (beforeContract.union.some((literal) => !afterUnion.has(literal))) changes.add('UNION_MEMBER_REMOVED');
  }
  if (beforeContract.target && afterContract.target && beforeContract.target !== afterContract.target) {
    changes.add('TYPE_TARGET_CHANGED');
  }
}

function hasContractShapeChange(beforeContract, afterContract) {
  const shapeOf = (contract) => ['params', 'members', 'union', 'target'].find((key) => contract[key] !== undefined) ?? null;
  // Literal único -> union que o contém é aditivo; o inverso remove literais.
  const additiveUnion = beforeContract.target && Array.isArray(afterContract.union)
    && afterContract.union.includes(beforeContract.target);
  return shapeOf(beforeContract) !== shapeOf(afterContract) && !additiveUnion;
}

/**
 * Mudanças quebráveis de contrato entre dois exports de mesmo nome/kind.
 * @param {string} kind
 * @param {any} beforeContract
 * @param {any} afterContract
 * @returns {string[]} códigos determinísticos ordenados
 */
export function diffExportContract(kind, beforeContract, afterContract) {
  if (!beforeContract || !afterContract) return [];
  const changes = new Set();
  if (hasContractShapeChange(beforeContract, afterContract)) changes.add('CONTRACT_SHAPE_CHANGED');
  if (Array.isArray(beforeContract.params) && Array.isArray(afterContract.params)) {
    diffParams(beforeContract.params, afterContract.params, changes);
    if (beforeContract.returnType && afterContract.returnType
      && beforeContract.returnType !== afterContract.returnType) changes.add('RETURN_TYPE_CHANGED');
  }
  if (Array.isArray(beforeContract.members) && Array.isArray(afterContract.members)) {
    diffMembers(beforeContract, afterContract, changes);
  }
  diffUnionAndTarget(beforeContract, afterContract, changes);
  return [...changes].sort(compareCodeUnits);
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
    const kind = resolveExportedSymbolKind(sym, localKinds);
    const signature = sym.signature ?? '';
    const contract = /\.(?:py|pyi|go|rs)$/iu.test(relPath) ? null : parseExportContract(kind, signature);
    byName.set(sym.name, { name: sym.name, kind, signature, ...(contract ? { contract } : {}) });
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
  const signatureChanged = [];
  const contractOf = (item) => item.contract
    ?? (/\.(?:py|pyi|go|rs)$/iu.test(file) ? null : parseExportContract(item.kind, item.signature ?? ''));

  for (const after of afterExports) {
    const before = beforeMap.get(after.name);
    if (!before) {
      added.push({ file, name: after.name, kind: after.kind, signature: after.signature });
    } else if (before.kind !== after.kind) {
      kindChanged.push({ file, name: after.name, beforeKind: before.kind, afterKind: after.kind });
    } else {
      const changes = diffExportContract(after.kind, contractOf(before), contractOf(after));
      if (changes.length > 0) signatureChanged.push({ file, name: after.name, kind: after.kind, changes });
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
    signatureChanged: signatureChanged.sort((a, b) => compareCodeUnits(a.name, b.name)),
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

function partitionBreakingChanges(removed, kindChanged, signatureChanged, acknowledgedSymbols) {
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
    ...signatureChanged.map((item) => ({
      code: 'EXPORT_SIGNATURE_CHANGED',
      file: item.file,
      name: item.name,
      kind: item.kind,
      changes: item.changes,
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
  const signatureChanged = [];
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
    signatureChanged.push(...diff.signatureChanged);
  }
  added.sort(compareApiEntries);
  removed.sort(compareApiEntries);
  kindChanged.sort(compareApiEntries);
  signatureChanged.sort(compareApiEntries);
  return { filesAnalyzed, added, removed, kindChanged, signatureChanged };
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
  const empty = { filesAnalyzed: 0, added: [], removed: [], kindChanged: [], signatureChanged: [], acknowledged: [], breaking: [], ok: true };
  if (typeof baseCommitSha !== 'string' || baseCommitSha.trim().length === 0) return empty;
  const eligibleFiles = collectEligibleApiFiles(changedFiles);
  if (eligibleFiles.length === 0) return empty;

  const { readAtRef, readCurrent } = createApiSurfaceReaders({
    repositoryRoot, headRef, readFileAtRef, readWorkingFile,
  });
  const { filesAnalyzed, added, removed, kindChanged, signatureChanged } = collectApiSurfaceChanges({
    eligibleFiles, baseCommitSha, readAtRef, readCurrent,
  });
  const { breaking, acknowledged } = partitionBreakingChanges(removed, kindChanged, signatureChanged, acknowledgedSymbols);
  return { filesAnalyzed, added, removed, kindChanged, signatureChanged, acknowledged, breaking, ok: breaking.length === 0 };
}

function formatBreakingChangeDetail(item) {
  if (item.code === 'EXPORT_SIGNATURE_CHANGED') {
    return `${item.file}: export '${item.name}' (${item.kind}) contrato alterado: ${(item.changes ?? []).join(', ')} (EXPORT_SIGNATURE_CHANGED)`;
  }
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

function isTierSBlocking(data, allowPaths) {
  return data?.tier === 'S' && !(Array.isArray(allowPaths) && allowPaths.length > 0);
}

/**
 * Monta o estágio de gate de superfície de API para o `runProductCheck`.
 * - Risco efetivo `high` (não-CI): fail-closed com `API_SURFACE_BREAKING_CHANGE`.
 * - Tier S (não-CI, sem --allow): idem — cerimônia reduzida não autoriza
 *   quebra de API/UI, e sem decisions não há ack possível no Tier S.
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
  const tierS = isTierSBlocking(data, allowPaths);
  return buildBreakingApiSurfaceResult({ apiSurface, details, ci, risk, tierS });
}

function buildBreakingApiSurfaceResult({ apiSurface, details, ci, risk, tierS = false }) {
  if (!ci && (risk === 'high' || tierS)) {
    return {
      stage: {
        name: 'api_surface',
        ok: false,
        failCode: 'API_SURFACE_BREAKING_CHANGE',
        summary: `${apiSurface.breaking.length} quebra(s) de superfície pública de API sem reconhecimento`,
        fixHint: tierS && risk !== 'high'
          ? 'Tier S não autoriza quebra de API/UI: restaure o contrato público ou remova tier:"S", documente a quebra em decisions na cerimônia padrão e peça ao humano para re-selar.'
          : "Restaure os exports removidos/alterados ou documente 'Quebra API: <simbolo>: <motivo>' em decisions do decision JSON e peça ao humano para re-selar.",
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
