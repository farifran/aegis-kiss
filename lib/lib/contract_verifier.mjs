import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { computeArchitectureDigest, findContractArchitectureViolations, loadArchitectureRulesOrNull, updateFenceState } from './architecture_rules.mjs';
import { executableCodeExtensionPattern } from './ast_adapters.mjs';
import { canonicalDigest, compareCodeUnits, escapeRegex } from './canonical_json.mjs';
import { annotateDiagnosticsWithJsonPointers, readContractJsonSource } from './contract_json.mjs';
import {
  CONTRACT_SECTIONS,
  CONTRACT_SEMANTICS_SCHEMA,
  CONTRACT_STAMP_SCHEMA,
  LEGACY_CONTRACT_STAMP_SCHEMA,
  LEGACY_REVIEW_STAMP_SCHEMA,
  REVIEW_STAMP_SCHEMA,
  buildContractDiagnostic,
  buildContractSealFlow as buildContractSealFlowFromManifest,
  casesHeadingPattern,
  decisionsHeadingPattern,
  outOfScopeHeadingPattern,
  resolveContractFixHint,
  scopeHeadingPattern,
  targetHeadingPattern,
} from './protocol_manifest.mjs';
import {
  defaultMaxSafeReadBytes,
  readSafeJson,
  readSafeUtf8Text,
  removeSafePath,
  resolveSafePathInRoot,
  writeFileAtomicSafe,
} from './safe_fs.mjs';
import { buildSanitizedGitEnv, defaultGitTimeoutMs } from './subprocess_env.mjs';
import {
  extractTestFileStem,
  ignoredDirectoryNames,
  inspectWorkspaceFreshness,
  isEditableProductPath,
  isPathCovered,
  isProductTestPath,
  isProtectedPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveSourceRoots,
  sourceRootsLabel,
} from './workspace_observer.mjs';
import { extractFileSymbols } from './workspace_skeleton.mjs';
import { aegisCommand } from './command_name.mjs';

const forbiddenPathPattern = /(?:\/etc\/|\/proc\/|\/sys\/|~[/\\]|\.\.[/\\])/u;
const outOfScopeLinePattern = /^\s*[-*]?\s*(?:\*\*)?(?:fora do escopo|out of scope)\b/iu;
const readOnlyLinePattern = /\b(?:inalterad[oa]|read-only|somente leitura)\b/iu;
const pendingMarkerCaseInsensitivePattern = /(?:\[\s*pendente\b|\bpending_q\d+\b|\btbd\b|\bfixme\b|\ba\s+definir\b|\btodo\s*:)/iu;
const pendingTodoCaseSensitivePattern = /\bTODO\b/u;
// A13: [novo] só marca o caminho adjacente (só separadores entre marcador e
// caminho, janela limitada); marcador em outra parte da linha não vaza.
const newMarkerSource = String.raw`(?:\[novo\]|\(novo\)|\[new\]|\(new\)|novo arquivo|arquivo novo|new file)`;
const adjacentNewAfterPattern = new RegExp(String.raw`^[\s` + '`' + String.raw`'")\],:;—–-]*${newMarkerSource}(?=$|[\s` + '`' + String.raw`'")\],:;.!?—–-])`, 'iu');
const adjacentNewBeforePattern = new RegExp(String.raw`(?:${newMarkerSource}|(?:^|[\s-])novo\s*:)[\s` + '`' + String.raw`'"([,:;—–-]*$`, 'iu');
const newTagSuffixPattern = /(?:\[novo\]|\(novo\)|\[new\]|\(new\))$/iu;
const separateTestDirPattern = /(?:^|\/)(?:tests?|__tests__)\//iu;
const ignoredScanDirs = new Set(ignoredDirectoryNames);
const gitShaPattern = /^[0-9a-f]{7,64}$/iu;
const symbolBeforeRefPattern = /`([A-Za-z_$][A-Za-z0-9_$]{2,})(?:[^`]*)`\s*\(\s*`?$/u;
const knownFileExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|yml|yaml|toml|sh|bash|py|pyi|go|rs|sql|env|lock|txt|cfg|ini|css|html|xml)$/iu;
const knownRootFilenamePattern = /^(?:Dockerfile|Makefile|Procfile|aegis|LICENSE|README|CHANGELOG)$/u;
const sha256HexPattern = /^[0-9a-f]{64}$/iu;

function contractReadFailure(contractRead, fail) {
  if (contractRead.status === 'MISSING') {
    return fail(`Sem contrato ativo; escreva .harness/runtime/decision.json compacto, rode ${aegisCommand} apply e valide via ${aegisCommand} verify-contract.`, 'CONTRACT_MISSING');
  }
  return contractRead.status !== 'OK'
    ? fail('contrato inválido, symlink ou fora do repositório.', 'CONTRACT_UNSAFE')
    : null;
}

function appendFreshnessWarning(warnings, freshness) {
  if (freshness.workspaceFreshness === 'CHANGED_SINCE_BASELINE') {
    warnings.push(`Código de produto foi alterado desde o último ${aegisCommand} brief; rode ${aegisCommand} brief novamente se o contexto ficou defasado.`);
  }
}

/**
 * @param {{ reseal?: boolean, markdown?: boolean }} [options]
 */
export function buildContractSealFlow(options = {}) {
  return buildContractSealFlowFromManifest(options);
}

function hasPendingMarker(line) {
  return pendingMarkerCaseInsensitivePattern.test(line) || pendingTodoCaseSensitivePattern.test(line);
}

function sameRoots(left, right) {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((item, idx) => item === right[idx]);
}

/**
 * @param {string} repositoryRoot
 * @param {{ timeoutMs?: number }} [options]
 */
export function resolveGitHeadSha(repositoryRoot, { timeoutMs = defaultGitTimeoutMs } = {}) {
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: buildSanitizedGitEnv(),
    }).trim();
    return gitShaPattern.test(out) ? out : null;
  } catch {
    return null;
  }
}

function buildRootPrefixAlternation(roots) {
  return [...new Set(roots.filter(Boolean))].map(escapeRegex).join('|');
}

// A1: charset de segmento inclui @+~%()[] e Unicode (letras/marcas/números);
// separador é / ou \ (repetido colapsa na normalização) e prefixo ./ é aceito.
// Prefixo colado de continuação de caminho (ex.: ésrc/, @src/, foo/src/) não
// casa subcaminho: rejeita em vez de truncar. '(' '[' são delimitadores.
const pathSegmentSource = String.raw`[\p{L}\p{N}\p{M}_@+~%()\[\].-]+`;
const pathSeparatorSource = String.raw`[/\\]+`;
const pathPrefixRejectSource = String.raw`(?<![\p{L}\p{N}\p{M}_@+~%.\/\\$#&=)\]}\-])`;
const pathSegmentPattern = /^[\p{L}\p{N}\p{M}_@+~%()[\].-]+$/u;

function buildContractPathSource(roots) {
  const dotPrefix = String.raw`(?:\./|\.\\)?`;
  if (roots.includes('.')) {
    // Com raiz '.' (repositório inteiro) não há prefixo: caminho tem '/' ou extensão.
    return String.raw`${dotPrefix}(?:${pathSegmentSource}(?:${pathSeparatorSource}${pathSegmentSource})+(?:${pathSeparatorSource})?|${pathSegmentSource}+\.${pathSegmentSource}+)`;
  }
  const rootAlt = buildRootPrefixAlternation(roots);
  if (!rootAlt) return null;
  return String.raw`${dotPrefix}(?:${rootAlt})${pathSeparatorSource}${pathSegmentSource}(?:${pathSeparatorSource}${pathSegmentSource})*(?:${pathSeparatorSource})?`;
}

function buildAuthorizedPathPattern(roots) {
  const source = buildContractPathSource(roots);
  return source ? new RegExp(`${pathPrefixRejectSource}(${source})`, 'gu') : null;
}

/**
 * Normalização lexical de token de caminho do contrato: \ vira /, // colapsa,
 * ./ some e segmentos . / .. resolvem sem tocar o disco (../ que escapa fica).
 * @param {string} raw
 */
function normalizeContractPathToken(raw) {
  const slashed = String(raw ?? '').trim().replaceAll('\\', '/');
  const trailingSlash = slashed.length > 1 && slashed.endsWith('/');
  const out = [];
  for (const segment of slashed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else out.push(segment);
      continue;
    }
    out.push(segment);
  }
  const joined = out.join('/');
  return trailingSlash && joined ? `${joined}/` : joined;
}

function isValidContractPathToken(normalized) {
  if (!normalized || normalized.startsWith('/')) return false;
  const body = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  return body.length > 0 && body.split('/').every((segment) => pathSegmentPattern.test(segment));
}

// Remove pontuação de frase e fechamentos desbalanceados do fim de um match
// sem crases; tag [novo] colada sai do caminho e vira flag de adjacência.
function trimUnquotedPathMatch(raw) {
  let path = raw;
  let taggedNew = false;
  for (;;) {
    const tag = path.match(newTagSuffixPattern);
    if (tag && path.length > tag[0].length) {
      taggedNew = true;
      path = path.slice(0, -tag[0].length);
      continue;
    }
    const last = path[path.length - 1];
    if (last && '.,;:!?'.includes(last)) { path = path.slice(0, -1); continue; }
    if (last === ')' && path.split(')').length > path.split('(').length) { path = path.slice(0, -1); continue; }
    if (last === ']' && path.split(']').length > path.split('[').length) { path = path.slice(0, -1); continue; }
    break;
  }
  return { path, taggedNew };
}

function hasTruncatingContinuation(line, end) {
  const next = line[end];
  if (!next) return false;
  if ('$#&=*<>|'.includes(next)) return /[\p{L}\p{N}\p{M}_@+~%()[\]./\\-]/u.test(line[end + 1] ?? '');
  if (next === ':') return !/^:L?\d+(?:-L?\d+)?(?=$|[\s`'")\],;:!?])/u.test(line.slice(end));
  return false;
}

function isNewAdjacent(line, start, end, taggedNew = false) {
  if (taggedNew) return true;
  const before = line.slice(Math.max(0, start - 40), start);
  const after = line.slice(end, end + 40);
  return adjacentNewBeforePattern.test(before) || adjacentNewAfterPattern.test(after);
}

// Entre crases o token vale inteiro: só a tag [novo] final sai dele, colada
// (`src/x.ts[novo]`) ou separada (`src/x.ts [novo]`), e somente se o restante
// for um caminho válido inteiro — senão o match segue inválido.
function parseQuotedPathToken(whole, anchored) {
  const spacedTag = whole.match(/\s+(?:\[novo\]|\(novo\)|\[new\]|\(new\))$/iu);
  const untagged = spacedTag ? whole.slice(0, -spacedTag[0].length) : whole;
  const valid = anchored.test(untagged);
  const tag = valid ? untagged.match(newTagSuffixPattern) : null;
  const gluedTag = Boolean(tag && untagged.length > tag[0].length);
  const path = gluedTag ? untagged.slice(0, -tag[0].length) : untagged;
  return {
    path,
    taggedNew: Boolean(spacedTag && valid) || gluedTag,
    invalid: !valid || !isValidContractPathToken(normalizeContractPathToken(path)),
  };
}

/**
 * Varre caminhos de uma linha sem truncar: trecho entre crases vale inteiro
 * (inválido vira match `invalid`, nunca subcaminho) e texto fora de crases usa
 * o padrão com charset largo + rejeição de prefixo/continuação.
 * @returns {Array<{ path: string, index: number, end: number, taggedNew: boolean, invalid: boolean }>}
 */
function scanContractPathMatches(line, roots) {
  const source = buildContractPathSource(roots);
  if (!source) return [];
  const anchored = new RegExp(`^(${source})$`, 'u');
  const rootPrefix = roots.includes('.')
    ? null
    : new RegExp(String.raw`^(?:\./|\.\\)?(?:${buildRootPrefixAlternation(roots)})[/\\]`, 'u');
  const matches = [];
  const blanked = line.replace(/`([^`\n]+)`/gu, (span, content, offset) => {
    const whole = content.trim().replace(/:L?\d+(?:-L?\d+)?$/u, '');
    const looksRooted = rootPrefix ? rootPrefix.test(whole) : /[/\\]/u.test(whole) || knownFileExtensionPattern.test(whole);
    if (whole && looksRooted) {
      matches.push({
        ...parseQuotedPathToken(whole, anchored),
        index: offset + 1,
        end: offset + span.length - 1,
      });
    }
    return ' '.repeat(span.length);
  });
  for (const match of blanked.matchAll(buildAuthorizedPathPattern(roots) ?? /$^/gu)) {
    const raw = match[1] ?? '';
    const index = match.index ?? 0;
    const end = index + raw.length;
    const { path, taggedNew } = trimUnquotedPathMatch(raw);
    if (!path) continue;
    matches.push({
      path,
      index,
      end,
      taggedNew,
      invalid: hasTruncatingContinuation(line, end) || !isValidContractPathToken(normalizeContractPathToken(path)),
    });
  }
  return matches.sort((a, b) => a.index - b.index);
}

function stripCommentsFromLine(line, inComment) {
  let out = '';
  let pos = 0;
  let inside = inComment;
  while (pos < line.length) {
    if (inside) {
      const endIdx = line.indexOf('-->', pos);
      if (endIdx === -1) return { text: out, inComment: true };
      pos = endIdx + 3;
      inside = false;
    } else {
      const startIdx = line.indexOf('<!--', pos);
      if (startIdx === -1) return { text: out + line.slice(pos), inComment: false };
      out += line.slice(pos, startIdx);
      pos = startIdx + 4;
      inside = true;
    }
  }
  return { text: out, inComment: inside };
}

function stripHtmlCommentsOutsideFences(rawText) {
  const normalized = typeof rawText === 'string' ? rawText.replace(/\r\n?/gu, '\n') : '';
  const out = [];
  let activeFence = null;
  let inComment = false;
  for (const line of normalized.split('\n')) {
    const fence = updateFenceState(line, activeFence);
    const insideFence = activeFence !== null || fence.activeFence !== null;
    activeFence = fence.activeFence;
    if (insideFence) {
      out.push(line);
      continue;
    }
    const stripped = stripCommentsFromLine(line, inComment);
    inComment = stripped.inComment;
    out.push(stripped.text);
  }
  return out.join('\n');
}

function normalizeSemanticText(raw) {
  return String(raw ?? '')
    .replace(/\s*\(\s*`?L\d+(?:-L\d+)?`?\s*\)/gu, '')
    .replace(/([\p{L}\p{N}\p{M}_@+~%()[\]./\\-]+):L\d+(?:-L\d+)?\b/gu, '$1')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/u, '')
    .replace(/\*\*/gu, '')
    .replace(/`/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function extractSemanticAuthorizedFiles(targetLines) {
  const byPath = new Map();
  for (const line of targetLines ?? []) {
    if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) continue;
    let searchFrom = 0;
    for (const candidate of extractTargetSectionCandidates(line, null)) {
      const idx = line.indexOf(candidate, searchFrom);
      if (idx !== -1) searchFrom = idx + candidate.length;
      const { path, taggedNew } = trimUnquotedPathMatch(candidate);
      const normalized = normalizeContractPathToken(path);
      if (!normalized) continue;
      const isNew = idx !== -1 && isNewAdjacent(line, idx, idx + candidate.length, taggedNew);
      byPath.set(normalized, Boolean(byPath.get(normalized)) || isNew);
    }
  }
  return [...byPath.entries()]
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([path, isNew]) => ({ path, isNew }));
}

function extractSemanticOutOfScope(sections, targetLines) {
  const sectionLines = collectSectionLines(sections, outOfScopeHeadingPattern, { includeSubheadings: true }) ?? [];
  const inlineLines = (targetLines ?? []).filter((line) => outOfScopeLinePattern.test(line));
  const items = new Set();
  for (const line of [...sectionLines, ...inlineLines]) {
    const cleaned = normalizeSemanticText(line).replace(/^(?:fora do escopo|out of scope)\s*:\s*/iu, '').trim();
    if (cleaned) items.add(cleaned);
  }
  return [...items].sort(compareCodeUnits);
}

function extractSemanticDecisionsAndRisk(sections, cleanedMarkdown) {
  const declared = extractContractRisk(cleanedMarkdown);
  const risk = declared.error ? `invalid:${declared.error}` : declared.risk;
  const rawLines = collectSectionLines(sections, decisionsHeadingPattern, { includeSubheadings: true }) ?? [];
  const decisions = rawLines
    .map((line) => normalizeSemanticText(line))
    .filter((line) => line.length > 0 && !/^(?:risco|risk)\s*:\s*(?:normal|alto|high)$/iu.test(line));
  return { risk, decisions };
}

/**
 * @param {string} cleanedLine
 * @returns {{ field: 'given' | 'when' | 'then', text: string } | null}
 */
function matchScenarioClause(cleanedLine) {
  const givenMatch = cleanedLine.match(/^(?:(?:dado|given)\s*:|(?:dado|given)\s+que\b)\s*(.*)$/iu);
  if (givenMatch) return { field: 'given', text: (givenMatch[1] ?? '').trim() };
  const whenMatch = cleanedLine.match(/^(?:quando|when)\s*:\s*(.*)$/iu);
  if (whenMatch) return { field: 'when', text: (whenMatch[1] ?? '').trim() };
  const thenMatch = cleanedLine.match(/^(?:ent[aã]o|then)\s*:\s*(.*)$/iu);
  if (thenMatch) return { field: 'then', text: (thenMatch[1] ?? '').trim() };
  return null;
}

function extractSemanticScenarios(sections) {
  const rawLines = collectSectionLines(sections, casesHeadingPattern, { includeSubheadings: true }) ?? [];
  /** @type {Array<{ id: string, title: string, given: string[], when: string[], then: string[] }>} */
  const scenarios = [];
  /** @type {{ id: string, title: string, given: string[], when: string[], then: string[] } | null} */
  let current = null;
  for (const line of rawLines) {
    if (outOfScopeLinePattern.test(line)) continue;
    const cleaned = normalizeSemanticText(line);
    if (!cleaned) continue;
    const clause = matchScenarioClause(cleaned);
    if (clause) {
      if (!current) {
        current = { id: '', title: '', given: [], when: [], then: [] };
        scenarios.push(current);
      }
      if (clause.text) current[clause.field].push(clause.text);
      continue;
    }
    const idMatch = cleaned.match(/\b(AC-\d+(?:-\d+)?)\b/iu);
    if (idMatch && idMatch[1]) {
      const id = idMatch[1].toUpperCase();
      const title = cleaned.replace(idMatch[0], '').replace(/^[\s:–—-]+/u, '').replace(/\s+/gu, ' ').trim();
      current = { id, title, given: [], when: [], then: [] };
      scenarios.push(current);
    }
  }
  return scenarios
    .map((s) => ({
      id: s.id,
      title: s.title,
      given: s.given.join(' ').trim(),
      when: s.when.join(' ').trim(),
      then: s.then.join(' ').trim(),
    }))
    .sort((a, b) => compareCodeUnits(a.id, b.id)
      || compareCodeUnits(a.title, b.title)
      || compareCodeUnits(a.given, b.given)
      || compareCodeUnits(a.when, b.when)
      || compareCodeUnits(a.then, b.then));
}

/**
 * Extrai a projeção semântica canônica do contrato (JSON determinístico).
 * Ignora formatação cosmética (espaços, linhas em branco, comentários HTML,
 * marcadores de lista, negrito/crases e faixas `:Ln-Lm`). Nunca lança exceção.
 * @param {string} markdown
 */
export function extractContractSemantics(markdown) {
  const cleaned = stripHtmlCommentsOutsideFences(markdown);
  const sections = splitMarkdownSections(cleaned);
  const targetLines = extractTargetSection(sections);
  const scopeLines = collectSectionLines(sections, scopeHeadingPattern, {
    includeSubheadings: true,
    excludePattern: outOfScopeHeadingPattern,
  }) ?? [];
  const scope = scopeLines.map((line) => normalizeSemanticText(line)).filter(Boolean);
  const authorizedFiles = extractSemanticAuthorizedFiles(targetLines);
  const outOfScope = extractSemanticOutOfScope(sections, targetLines);
  const { risk, decisions } = extractSemanticDecisionsAndRisk(sections, cleaned);
  const scenarios = extractSemanticScenarios(sections);
  return {
    schema: CONTRACT_SEMANTICS_SCHEMA,
    scope,
    authorizedFiles,
    outOfScope,
    decisions,
    risk,
    scenarios,
  };
}

/**
 * Digest SHA-256 sobre a projeção semântica canônica do contrato.
 * @param {string} markdown
 */
export function computeContractSemanticDigest(markdown) {
  return canonicalDigest(extractContractSemantics(markdown));
}

export function computeContractDigest(contractText) {
  return computeContractSemanticDigest(contractText);
}

/**
 * @param {{
 *   stampPath: string,
 *   contractText: string,
 *   sourceRoots: Iterable<string>,
 *   authorizedPaths: Iterable<string>,
 *   baseCommitSha?: string | null,
 *   repositoryRoot?: string | null | undefined,
 *   risk?: 'normal' | 'high' | null,
 * }} options
 */
export async function writeContractVerificationStamp({
  stampPath,
  contractText,
  sourceRoots,
  authorizedPaths,
  baseCommitSha = null,
  repositoryRoot = undefined,
  risk = null,
}) {
  const normalizedBaseSha = typeof baseCommitSha === 'string' && gitShaPattern.test(baseCommitSha.trim())
    ? baseCommitSha.trim()
    : null;
  const normalizedPaths = [...authorizedPaths];
  const resolvedRisk = risk === 'normal' || risk === 'high'
    ? risk
    : evaluateEffectiveContractRisk({
      markdown: contractText,
      authorizedPaths: normalizedPaths,
      repositoryRoot: repositoryRoot ?? null,
    }).risk;
  const semanticDigest = computeContractSemanticDigest(contractText);
  const payload = `${JSON.stringify({
    schema: CONTRACT_STAMP_SCHEMA,
    contractSemanticDigest: semanticDigest,
    contractDigest: semanticDigest,
    sourceRoots: [...sourceRoots],
    authorizedPaths: normalizedPaths,
    scenarioIds: extractScenarioIds(contractText),
    risk: resolvedRisk,
    architectureDigest: repositoryRoot ? computeArchitectureDigest(repositoryRoot) : null,
    baseCommitSha: normalizedBaseSha,
  }, null, 2)}\n`;
  await writeFileAtomicSafe(stampPath, payload, { repositoryRoot, unsafeError: 'unsafe_contract_stamp_symlink' });
}

/**
 * @param {string} stampPath
 * @param {{ repositoryRoot?: string | null | undefined }} [options]
 */
export function clearContractVerificationStamp(stampPath, { repositoryRoot = undefined } = {}) {
  removeSafePath(stampPath, { repositoryRoot, throwOnUnsafe: false });
}

function resolveValidStampDigest(parsed) {
  const semantic = parsed?.contractSemanticDigest;
  if (typeof semantic !== 'string' || !sha256HexPattern.test(semantic)) return null;
  if (parsed.contractDigest !== undefined && parsed.contractDigest !== semantic) return null;
  return semantic;
}

function isOptionalStringArray(value) {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
}

function hasValidStampFieldTypes(parsed) {
  // Campos consumidos a jusante: tipo errado invalida o selo, não coage nem ignora.
  if (!isOptionalStringArray(parsed.scenarioIds)) return false;
  if (!isOptionalStringArray(parsed.sourceRoots)) return false;
  if (!isOptionalStringArray(parsed.authorizedPaths)) return false;
  if (![undefined, 'normal', 'high'].includes(parsed.risk)) return false;
  if (!(parsed.baseCommitSha === undefined || parsed.baseCommitSha === null
    || typeof parsed.baseCommitSha === 'string')) return false;
  const arch = parsed.architectureDigest;
  return arch === undefined || arch === null
    || (typeof arch === 'string' && sha256HexPattern.test(arch));
}

function isValidContractStamp(parsed) {
  return parsed?.schema === CONTRACT_STAMP_SCHEMA
    && Boolean(resolveValidStampDigest(parsed))
    && hasValidStampFieldTypes(parsed);
}

// Leitura única do carimbo: validade, legado e status saem do mesmo snapshot
// (sem reler entre checagens, onde o arquivo poderia trocar no meio).
function readStampOnce(stampPath, repositoryRoot) {
  return readSafeJson(stampPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
}

function parseContractStampValue(value) {
  return isValidContractStamp(value) ? value : null;
}

function isLegacyStampValue(value, expectedLegacySchema) {
  return value?.schema === expectedLegacySchema;
}

function stampContextError(stamp, repositoryRoot, sourceRoots) {
  if (stamp.architectureDigest && stamp.architectureDigest !== computeArchitectureDigest(repositoryRoot)) {
    return {
      code: 'CONTRACT_STAMP_STALE_ARCHITECTURE',
      reason: `ARCHITECTURE.md mudou após a validação do contrato; rode ${aegisCommand} brief e ${aegisCommand} verify-contract novamente.`,
    };
  }
  return sameRoots(stamp.sourceRoots, resolveSourceRoots(repositoryRoot, sourceRoots))
    ? null
    : {
      code: 'CONTRACT_STAMP_STALE_SOURCE_ROOTS',
      reason: `Raízes de produto mudaram desde a validação do contrato; rode ${aegisCommand} verify-contract novamente.`,
    };
}

/**
 * @param {string} stampPath
 * @param {{ repositoryRoot?: string | null | undefined }} [options]
 */
export function readContractVerificationStamp(stampPath, { repositoryRoot = undefined } = {}) {
  const readRes = readStampOnce(stampPath, repositoryRoot);
  return readRes.status === 'OK' ? parseContractStampValue(readRes.value) : null;
}

const reviewStampVerdicts = new Set(['PASS', 'SKIP']);
const reviewDigestPattern = /^[0-9a-f]{64}$/iu;

/** Erro do gate de reviewer independente; só risco alto exige identidade configurada + digest. */
export function independentReviewError({ repositoryRoot, risk, verdict, reviewerId = null, reviewDigest = null }) {
  if (risk !== 'high') return null;
  if (verdict === 'SKIP') return `Contrato de risco alto não aceita SKIP: registre a auditoria S4.1 com ${aegisCommand} record-review PASS.`;
  const configured = loadProjectConfig(repositoryRoot).independentReviewerId;
  if (!configured) return 'Contrato de risco alto exige reviewer independente: configure independentReviewerId em .harness/config/project.json.';
  if (reviewerId !== configured) return `Contrato de risco alto exige o reviewer configurado (${configured}): registre com --reviewer ${configured}.`;
  if (!reviewDigestPattern.test(reviewDigest ?? '')) return 'Contrato de risco alto exige --review-digest <sha256 da revisão> (só o digest, sem saída bruta).';
  return null;
}

/**
 * @param {{
 *   stampPath: string,
 *   contractText: string,
 *   verdict: string,
 *   reviewerId?: string | null,
 *   reviewDigest?: string | null,
 *   repositoryRoot?: string | null | undefined,
 * }} options
 */
export async function writeReviewStamp({
  stampPath,
  contractText,
  verdict,
  reviewerId = null,
  reviewDigest = null,
  repositoryRoot = undefined,
}) {
  if (!reviewStampVerdicts.has(verdict)) throw new Error('invalid_review_verdict');
  if (reviewDigest !== null && !reviewDigestPattern.test(reviewDigest)) throw new Error('invalid_review_digest');
  const semanticDigest = computeContractSemanticDigest(contractText);
  const payload = `${JSON.stringify({
    schema: REVIEW_STAMP_SCHEMA,
    verdict,
    contractSemanticDigest: semanticDigest,
    contractDigest: semanticDigest,
    ...(reviewerId ? { reviewerId } : {}),
    ...(reviewDigest ? { reviewDigest: reviewDigest.toLowerCase() } : {}),
  }, null, 2)}\n`;
  await writeFileAtomicSafe(stampPath, payload, { repositoryRoot, unsafeError: 'unsafe_review_stamp_symlink' });
}

function parseReviewStampValue(parsed) {
  if (parsed?.schema !== REVIEW_STAMP_SCHEMA
    || !reviewStampVerdicts.has(parsed.verdict)
    || !resolveValidStampDigest(parsed)
    || (parsed.reviewerId !== undefined && typeof parsed.reviewerId !== 'string')
    || (parsed.reviewDigest !== undefined
      && !(typeof parsed.reviewDigest === 'string' && reviewDigestPattern.test(parsed.reviewDigest)))) {
    return null;
  }
  return parsed;
}

/**
 * @param {string} stampPath
 * @param {{ repositoryRoot?: string | null | undefined }} [options]
 */
export function readReviewStamp(stampPath, { repositoryRoot = undefined } = {}) {
  const readRes = readStampOnce(stampPath, repositoryRoot);
  return readRes.status === 'OK' ? parseReviewStampValue(readRes.value) : null;
}

function buildInvalidOrMissingReviewFailure(rawValue, risk, rawStatus) {
  const required = risk === 'high';
  if (isLegacyStampValue(rawValue, LEGACY_REVIEW_STAMP_SCHEMA)) {
    return {
      ok: false,
      required,
      status: /** @type {'LEGACY_V1'} */ ('LEGACY_V1'),
      code: 'CONTRACT_STAMP_VERSION_MISMATCH',
      reason: `Carimbo de revisão legado v1 (${LEGACY_REVIEW_STAMP_SCHEMA}) incompatível com ${REVIEW_STAMP_SCHEMA}; re-registre a auditoria S4.1 e re-sele o contrato: ${buildContractSealFlow({ reseal: true })}.`,
      stamp: null,
    };
  }
  if (rawStatus !== 'MISSING') {
    const recoveryHint = required
      ? `re-registre com ${aegisCommand} record-review PASS --reviewer <id> --review-digest <sha256>`
      : `substitua com ${aegisCommand} record-review PASS ou remova .harness/runtime/contract-review.json residual`;
    return {
      ok: false,
      required,
      status: /** @type {'INVALID'} */ ('INVALID'),
      code: 'REVIEW_STAMP_INVALID',
      reason: `Carimbo S4.1 em .harness/runtime/contract-review.json inválido, malformado ou inseguro; ${recoveryHint}.`,
      stamp: null,
    };
  }
  return {
    ok: false,
    required: true,
    status: /** @type {'UNVERIFIED'} */ ('UNVERIFIED'),
    code: 'REVIEW_STAMP_MISSING',
    reason: `Auditoria S4.1 ainda não registrada para este contrato de risco alto (carimbo ausente); ${buildContractSealFlow()}.`,
    stamp: null,
  };
}

function resolveEffectiveReviewRisk(contractText, repositoryRoot) {
  const { risk, error } = evaluateEffectiveContractRisk({ markdown: contractText, repositoryRoot });
  return !error && risk === 'normal' ? 'normal' : 'high';
}

function validatePresentReviewStamp({ stamp, repositoryRoot, risk, contractText }) {
  const required = risk === 'high';
  const reviewerError = independentReviewError({
    repositoryRoot,
    risk,
    verdict: stamp.verdict,
    reviewerId: stamp.reviewerId ?? null,
    reviewDigest: stamp.reviewDigest ?? null,
  });
  if (reviewerError) {
    return { ok: false, required, status: /** @type {'INVALID'} */ ('INVALID'), code: 'REVIEW_STAMP_REVIEWER_INVALID', reason: reviewerError, stamp: null };
  }
  if (resolveValidStampDigest(stamp) !== computeContractSemanticDigest(contractText)) {
    return {
      ok: false,
      required,
      status: /** @type {'STALE'} */ ('STALE'),
      code: 'REVIEW_STAMP_STALE',
      reason: `Carimbo de revisão defasado: contrato mudou após a auditoria S4.1; reaudite o delta e valide o contrato: ${buildContractSealFlow()}.`,
      stamp: null,
    };
  }
  return { ok: true, required, status: /** @type {'ATTESTED'} */ ('ATTESTED'), reason: null, stamp };
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   stampPath?: string | null,
 *   contractText?: string | null,
 * }} options
 */
export function validateReviewStamp({ repositoryRoot, contractPath, stampPath = null, contractText: preReadText = null }) {
  const contractRead = typeof preReadText === 'string'
    ? { status: 'OK', text: preReadText }
    : readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return {
      ok: false,
      required: false,
      status: /** @type {'UNVERIFIED'} */ ('UNVERIFIED'),
      code: 'CONTRACT_MISSING',
      reason: `Sem contrato ativo; escreva .harness/runtime/decision.json compacto, rode ${aegisCommand} apply e valide o contrato: ${buildContractSealFlow()}.`,
      stamp: null,
    };
  }
  if (contractRead.status !== 'OK') {
    return { ok: false, required: true, status: /** @type {'INVALID'} */ ('INVALID'), code: 'CONTRACT_UNSAFE', reason: 'contrato inválido, symlink ou fora do repositório.', stamp: null };
  }

  const contractText = contractRead.text ?? '';
  const effectiveRisk = resolveEffectiveReviewRisk(contractText, repositoryRoot);
  const resolvedStampPath = stampPath ?? resolve(dirname(contractPath), 'contract-review.json');
  const rawRead = readStampOnce(resolvedStampPath, repositoryRoot);
  if (rawRead.status === 'MISSING' && effectiveRisk === 'normal') {
    return { ok: true, required: false, status: /** @type {'NOT_REQUIRED'} */ ('NOT_REQUIRED'), reason: null, stamp: null };
  }

  const stamp = rawRead.status === 'OK' ? parseReviewStampValue(rawRead.value) : null;
  if (!stamp) return buildInvalidOrMissingReviewFailure(rawRead.value, effectiveRisk, rawRead.status);
  return validatePresentReviewStamp({ stamp, repositoryRoot, risk: effectiveRisk, contractText });
}

function validateBaseCommitAncestry(repositoryRoot, rawBaseCommitSha, timeoutMs = defaultGitTimeoutMs) {
  if (typeof rawBaseCommitSha !== 'string' || !rawBaseCommitSha.trim()) {
    return { ok: true, baseCommitSha: null, reason: null };
  }
  const sha = rawBaseCommitSha.trim();
  if (!gitShaPattern.test(sha)) {
    return {
      ok: false,
      code: 'CONTRACT_BASE_COMMIT_INVALID',
      baseCommitSha: null,
      reason: `Selo contract-verified.json contém baseCommitSha inválido; rode ${aegisCommand} brief e ${aegisCommand} verify-contract novamente.`,
    };
  }
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], {
      cwd: repositoryRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: buildSanitizedGitEnv(),
    });
  } catch {
    return {
      ok: false,
      code: 'CONTRACT_BASE_COMMIT_NOT_ANCESTOR',
      baseCommitSha: null,
      reason: `Commit base ${sha.slice(0, 12)} não é mais ancestral de HEAD (amend/rebase detectado); rode ${aegisCommand} brief e ${aegisCommand} verify-contract novamente.`,
    };
  }
  return { ok: true, baseCommitSha: sha, reason: null };
}

function resolveValidatedStampRisk(stamp, contractText, repositoryRoot) {
  const effectiveRisk = evaluateEffectiveContractRisk({
    markdown: contractText ?? '',
    authorizedPaths: Array.isArray(stamp.authorizedPaths) ? stamp.authorizedPaths : undefined,
    repositoryRoot,
  }).risk;
  if (stamp.risk === 'high' || effectiveRisk === 'high') return 'high';
  return stamp.risk ?? effectiveRisk;
}

function readContractStampSnapshot(stampPath, repositoryRoot) {
  const read = readStampOnce(stampPath, repositoryRoot);
  return {
    stamp: read.status === 'OK' ? parseContractStampValue(read.value) : null,
    rawValue: read.value,
    rawStatus: read.status,
  };
}

function resolveContractRead(contractPath, repositoryRoot, preReadText) {
  return typeof preReadText === 'string'
    ? { status: 'OK', text: preReadText }
    : readSafeContractText(contractPath, { repositoryRoot });
}

/** @param {any} rawValue @param {string | null} [rawStatus] */
function buildMissingContractStampFailure(rawValue, rawStatus = null) {
  const base = { ok: false, stamp: null, contractText: null, baseCommitSha: null, risk: /** @type {string} */ ('normal') };
  if (isLegacyStampValue(rawValue, LEGACY_CONTRACT_STAMP_SCHEMA)) {
    return {
      ...base,
      code: 'CONTRACT_STAMP_VERSION_MISMATCH',
      reason: `Selo legado v1 (${LEGACY_CONTRACT_STAMP_SCHEMA}) incompatível com ${CONTRACT_STAMP_SCHEMA}; migre re-selando o contrato: ${buildContractSealFlow({ reseal: true })}.`,
    };
  }
  return {
    ...base,
    code: rawStatus === 'MISSING' ? 'CONTRACT_STAMP_MISSING' : 'CONTRACT_STAMP_INVALID',
    reason: `contrato ainda não foi validado (selo ausente ou inválido); rode ${aegisCommand} verify-contract antes de editar ou checar arquivos de produto.`,
  };
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   stampPath?: string | null,
 *   sourceRoots?: string[] | null,
 *   timeoutMs?: number,
 *   contractText?: string | null,
 * }} options
 */
export function validateContractStamp({
  repositoryRoot, contractPath, stampPath = null, sourceRoots = null,
  timeoutMs = defaultGitTimeoutMs, contractText: preReadText = null,
}) {
  const fail = (reason, code) => ({
    ok: false, code, reason, stamp: null, contractText: null, baseCommitSha: null, risk: /** @type {string} */ ('normal'),
  });
  const contractRead = resolveContractRead(contractPath, repositoryRoot, preReadText);
  const readFailure = contractReadFailure(contractRead, fail);
  if (readFailure) return readFailure;

  const resolvedStampPath = stampPath ?? resolve(dirname(contractPath), 'contract-verified.json');
  const { stamp, rawValue, rawStatus } = readContractStampSnapshot(resolvedStampPath, repositoryRoot);
  if (!stamp) return buildMissingContractStampFailure(rawValue, rawStatus);

  const contractText = contractRead.text ?? '';
  if (resolveValidStampDigest(stamp) !== computeContractSemanticDigest(contractText)) {
    return fail(`contract.md foi alterado após validação; rode ${aegisCommand} verify-contract novamente.`, 'CONTRACT_STAMP_STALE_DIGEST');
  }
  const contextError = stampContextError(stamp, repositoryRoot, sourceRoots);
  if (contextError) return fail(contextError.reason, contextError.code);

  const ancestry = validateBaseCommitAncestry(repositoryRoot, stamp.baseCommitSha, timeoutMs);
  if (!ancestry.ok) return fail(ancestry.reason, ancestry.code);

  return {
    ok: true,
    reason: null,
    stamp,
    contractText: contractRead.text,
    baseCommitSha: ancestry.baseCommitSha,
    risk: resolveValidatedStampRisk(stamp, contractRead.text, repositoryRoot),
  };
}

function readStampForContinuity(stampPath, repositoryRoot) {
  const raw = readStampOnce(stampPath, repositoryRoot);
  if (raw.status !== 'OK') return null;
  const current = parseContractStampValue(raw.value);
  if (current) return current;
  if (isLegacyStampValue(raw.value, LEGACY_CONTRACT_STAMP_SCHEMA)
    && Array.isArray(raw.value.scenarioIds)
    && raw.value.scenarioIds.every((id) => typeof id === 'string')
    && (raw.value.baseCommitSha === undefined || raw.value.baseCommitSha === null
      || typeof raw.value.baseCommitSha === 'string')) {
    return raw.value;
  }
  return null;
}

/**
 * @param {{ repositoryRoot: string, contractPath: string, stampPath?: string | null | undefined, baseCommitSha?: string | null | undefined }} options
 * @returns {string[]}
 */
export function validateContractContinuity({ repositoryRoot, contractPath, stampPath = null, baseCommitSha = null }) {
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  const stamp = readStampForContinuity(
    stampPath ?? resolve(dirname(contractPath), 'contract-verified.json'),
    repositoryRoot,
  );
  if (contractRead.status !== 'OK' || !Array.isArray(stamp?.scenarioIds)) return [];
  if (stamp.baseCommitSha && baseCommitSha && stamp.baseCommitSha !== baseCommitSha) return [];
  const contractText = contractRead.text ?? '';
  const currentIds = new Set(extractScenarioIds(contractText));
  const retiredIds = new Set([...contractText.matchAll(/\bAposenta(?:r)?\s+(AC-\d+(?:-\d+)?)\s*[:—-]\s*\S/giu)].map((m) => (m[1] ?? '').toUpperCase()));
  const removed = stamp.scenarioIds.filter((id) => !currentIds.has(id) && !retiredIds.has(id));
  return removed.length === 0 ? [] : [
    `Continuidade do contrato: ${removed.join(', ')} removido(s) do contrato selado sem aposentadoria explícita; restaure o cenário ou declare em Decisões: "- Aposenta ${removed[0]}: <motivo>".`,
  ];
}

// Aceita rótulos em texto puro, negrito ou código, exigindo texto não vazio após o rótulo.
function scenarioLabelPattern(labels, allowQue = false) {
  const core = `(?:${labels})`;
  const variants = [`\\*\\*${core}:\\*\\*`, `\\*\\*${core}\\*\\*:`, `\`${core}:\``, `\`${core}\`:`, `${core}:`];
  if (allowQue) variants.push(`\\*\\*${core}\\s+que\\*\\*`, `${core}\\s+que\\b`);
  return new RegExp(`^[ \\t]*(?:[-*]|\\d+\\.)?[ \\t]*(?:${variants.join('|')})[ \\t]*\\S`, 'iu');
}

const givenLabelPattern = scenarioLabelPattern('Dado|Given', true);
const whenLabelPattern = scenarioLabelPattern('Quando|When');
const thenLabelPattern = scenarioLabelPattern('Ent[aã]o|Then');

function splitMarkdownSections(markdown) {
  const sections = [];
  let current = { level: 0, heading: '', lines: /** @type {string[]} */ ([]) };
  let fence = null;
  for (const line of String(markdown ?? '').split('\n')) {
    const fenceState = updateFenceState(line, fence);
    fence = fenceState.activeFence;
    if (fenceState.matched) {
      current.lines.push(line);
      continue;
    }
    const hm = !fence ? line.match(/^(#{1,6})\s+(.+)$/u) : null;
    if (hm && hm[1] && hm[2]) {
      sections.push(current);
      current = { level: hm[1].length, heading: hm[2].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  return sections;
}

/**
 * @param {any} section
 * @param {(s: any) => boolean} predicate
 * @param {RegExp} headingPattern
 * @param {RegExp | null} excludePattern
 */
function matchesSectionHeading(section, predicate, headingPattern, excludePattern) {
  if (!section.heading || !predicate(section)) return false;
  if (!headingPattern.test(section.heading)) return false;
  return !(excludePattern && excludePattern.test(section.heading));
}

/**
 * @param {any[]} sections
 * @param {(s: any) => boolean} predicate
 * @param {RegExp} headingPattern
 * @param {{ includeSubheadings?: boolean, excludePattern?: RegExp | null }} [options]
 */
function collectTierSectionLines(sections, predicate, headingPattern, { includeSubheadings = false, excludePattern = null } = {}) {
  const collected = [];
  let matched = false;
  for (let i = 0; i < sections.length; i += 1) {
    const s = sections[i];
    if (!matchesSectionHeading(s, predicate, headingPattern, excludePattern)) continue;
    matched = true;
    collected.push(...s.lines);
    while (i + 1 < sections.length && sections[i + 1].level > s.level) {
      i += 1;
      if (includeSubheadings && sections[i].heading) collected.push(sections[i].heading);
      collected.push(...sections[i].lines);
    }
  }
  return matched ? collected : null;
}

/**
 * @param {any[]} sections
 * @param {RegExp} headingPattern
 * @param {{ includeSubheadings?: boolean, excludePattern?: RegExp | null }} [options]
 */
function collectSectionLines(sections, headingPattern, { includeSubheadings = false, excludePattern = null } = {}) {
  const singleDocTitle = sections.filter((s) => s.level === 1).length === 1 && sections.some((s) => s.level === 2);
  const tiers = [
    (s) => s.level > 0 && s.level <= 2 && !(singleDocTitle && s.level === 1),
    (s) => s.level === 1,
    (s) => s.level >= 3,
  ];
  for (const predicate of tiers) {
    const found = collectTierSectionLines(sections, predicate, headingPattern, { includeSubheadings, excludePattern });
    if (found) return found;
  }
  return null;
}

function extractTargetSection(sections) {
  return collectSectionLines(sections, targetHeadingPattern);
}

function getCasesSectionLines(markdown) {
  return collectSectionLines(splitMarkdownSections(markdown), casesHeadingPattern, { includeSubheadings: true })
    ?? String(markdown ?? '').split('\n');
}

export function countContractScenarios(markdown) {
  const lines = getCasesSectionLines(markdown);
  return Math.min(
    lines.filter((l) => givenLabelPattern.test(l)).length,
    lines.filter((l) => whenLabelPattern.test(l)).length,
    lines.filter((l) => thenLabelPattern.test(l)).length,
  );
}

export function extractScenarioIds(markdown) {
  const ids = new Set();
  for (const line of getCasesSectionLines(markdown)) {
    if (outOfScopeLinePattern.test(line)) continue;
    for (const m of line.matchAll(/\b(AC-\d+(?:-\d+)?)\b/gu)) ids.add(m[1]);
  }
  return [...ids];
}

/** Perfil de risco do contrato: ausência = normal (compatível); alto tem consequência mecânica no gate de revisão. */
export function extractContractRisk(markdown) {
  const lines = collectSectionLines(splitMarkdownSections(markdown), decisionsHeadingPattern) ?? [];
  const declared = lines.flatMap((line) => {
    const cleaned = line.replace(/\*\*/gu, '').replace(/`/gu, '');
    const match = cleaned.match(/^\s*[-*]?\s*(?:risco|risk)\s*:\s*(\S+)\s*$/iu);
    return match ? [match[1].toLowerCase()] : [];
  });
  if (declared.length === 0) return { risk: 'normal', error: null };
  if (declared.length > 1) return { risk: 'normal', error: 'Declare Risco uma única vez em Decisões: normal ou alto.' };
  if (declared[0] === 'normal') return { risk: 'normal', error: null };
  if (declared[0] === 'alto' || declared[0] === 'high') return { risk: 'high', error: null };
  return { risk: 'normal', error: `Risco inválido "${declared[0]}": use normal ou alto em Decisões.` };
}

const manifestOrLockfilePattern = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?)$/iu;
const governancePathPattern = /(?:^|\/)ARCHITECTURE\.md$|^\.harness\/config(?:\/|$)/iu;
const acRetirementDirectivePattern = /\bAposenta(?:r)?\s+(AC-\d+(?:-\d+)?)\s*[:—-]\s*\S/iu;
const testPathForRiskPattern = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[a-z0-9]+|test_[^/]+\.py|[^/]+_test\.(?:py|go))$/iu;
const testRemovalVerbPattern = /\b(?:remover|remocao|remo[cç][aã]o|deletar|excluir|apagar|remove|delete|drop)\b/iu;

function normalizeRiskPathToken(raw) {
  return normalizeContractPathToken(trimUnquotedPathMatch(cleanPathToken(String(raw ?? ''))).path);
}

function collectActiveTargetLinesAndTokens(markdown, repositoryRoot) {
  const targetLines = extractTargetSection(splitMarkdownSections(markdown)) ?? [];
  const activeLines = targetLines.filter((line) => !outOfScopeLinePattern.test(line) && !readOnlyLinePattern.test(line));
  const tokens = new Set();
  for (const line of activeLines) {
    for (const candidate of extractTargetSectionCandidates(line, repositoryRoot)) {
      const normalized = normalizeRiskPathToken(candidate);
      if (normalized) tokens.add(normalized);
    }
    for (const match of line.matchAll(/`([^`\n]+)`/gu)) {
      const normalized = normalizeRiskPathToken(match[1]);
      if (normalized && !normalized.includes(' ')) tokens.add(normalized);
    }
  }
  return { activeLines, tokens: [...tokens].sort(compareCodeUnits) };
}

function hasTestRetirementOrRemoval(markdown, activeLines, repositoryRoot) {
  if (acRetirementDirectivePattern.test(String(markdown ?? ''))) return true;
  for (const line of activeLines) {
    if (!testRemovalVerbPattern.test(line)) continue;
    const candidates = extractTargetSectionCandidates(line, repositoryRoot);
    if (candidates.some((c) => testPathForRiskPattern.test(normalizeRiskPathToken(c)) || isProductTestPath(c))) {
      return true;
    }
  }
  return false;
}

function resolvePathsForRiskEvaluation(markdown, authorizedPaths, repositoryRoot, projectConfig) {
  if (authorizedPaths !== undefined) {
    return [...new Set([...authorizedPaths].map((p) => normalizeRiskPathToken(p)).filter(Boolean))].sort(compareCodeUnits);
  }
  if (repositoryRoot) {
    const effectiveRoots = resolveSourceRoots(repositoryRoot);
    return extractAuthorizedPaths(markdown, effectiveRoots, repositoryRoot, projectConfig?.protectedPaths ?? []).authorizedPaths;
  }
  return extractAuthorizedPaths(markdown).authorizedPaths;
}

function collectInferredRiskSignals({ markdown, paths, effectiveSensitivePaths, repositoryRoot, maxNormalAuthorizedFiles }) {
  /** @type {Array<{ code: string, reason: string }>} */
  const signals = [];
  const { activeLines, tokens } = collectActiveTargetLinesAndTokens(markdown, repositoryRoot);
  const allScopeTokens = [...new Set([...paths, ...tokens])].sort(compareCodeUnits);

  const matchedSensitive = paths.filter((p) => isProtectedPath(p, effectiveSensitivePaths));
  if (matchedSensitive.length > 0) {
    signals.push({ code: 'SENSITIVE_PATH', reason: `Caminho sensível autorizado: ${matchedSensitive.join(', ')}.` });
  }
  const matchedManifests = allScopeTokens.filter((p) => manifestOrLockfilePattern.test(p));
  if (matchedManifests.length > 0) {
    signals.push({ code: 'MANIFEST_OR_LOCKFILE', reason: `Manifesto ou lockfile de dependências no escopo: ${matchedManifests.join(', ')}.` });
  }
  const matchedGovernance = allScopeTokens.filter((p) => governancePathPattern.test(p));
  if (matchedGovernance.length > 0) {
    signals.push({ code: 'ARCHITECTURE_OR_HARNESS_GOVERNANCE', reason: `Governança de arquitetura ou harness no escopo: ${matchedGovernance.join(', ')}.` });
  }
  if (hasTestRetirementOrRemoval(markdown, activeLines, repositoryRoot)) {
    signals.push({ code: 'TEST_RETIREMENT_OR_REMOVAL', reason: 'Aposentadoria de cenário AC-* ou remoção de teste detectada no contrato.' });
  }
  const fanoutLimit = Number.isInteger(maxNormalAuthorizedFiles) && maxNormalAuthorizedFiles > 0 ? maxNormalAuthorizedFiles : 10;
  if (paths.length > fanoutLimit) {
    signals.push({ code: 'HIGH_FANOUT_SCOPE', reason: `Escopo de alto fan-out: ${paths.length} arquivos autorizados (limite normal: ${fanoutLimit}).` });
  }
  return signals.sort((a, b) => compareCodeUnits(a.code, b.code) || compareCodeUnits(a.reason, b.reason));
}

/**
 * Calcula o risco efetivo do contrato (`max(declarado, inferido)`) a partir de sinais
 * determinísticos objetivos, mantendo `extractContractRisk` como parser retrocompatível.
 * @param {{
 *   markdown: string,
 *   authorizedPaths?: Iterable<string>,
 *   repositoryRoot?: string | null,
 *   sensitivePaths?: string[] | null,
 *   maxNormalAuthorizedFiles?: number,
 * }} options
 */
export function evaluateEffectiveContractRisk(options) {
  const { markdown, authorizedPaths, repositoryRoot = null, sensitivePaths = null, maxNormalAuthorizedFiles = 10 } = options;
  const declared = extractContractRisk(markdown);
  const projectConfig = repositoryRoot ? loadProjectConfig(repositoryRoot) : null;
  const effectiveSensitivePaths = Array.isArray(sensitivePaths)
    ? sensitivePaths
    : (projectConfig?.sensitivePaths ?? []);
  const paths = resolvePathsForRiskEvaluation(markdown, authorizedPaths, repositoryRoot, projectConfig);
  const signals = collectInferredRiskSignals({
    markdown,
    paths,
    effectiveSensitivePaths,
    repositoryRoot,
    maxNormalAuthorizedFiles,
  });
  const inferredRisk = signals.length > 0 ? 'high' : 'normal';
  const risk = declared.risk === 'high' || inferredRisk === 'high' ? 'high' : 'normal';
  return {
    risk,
    declaredRisk: declared.risk,
    inferredRisk,
    elevated: declared.risk !== 'high' && risk === 'high',
    signals,
    error: declared.error,
  };
}

function cleanPathToken(raw, quoted = false) {
  const trimmed = String(raw ?? '').trim();
  // Entre crases vale o token inteiro (sem aparar parênteses/pontuação dele).
  if (quoted) return trimmed.replace(/:L?\d+(?:-L?\d+)?$/u, '');
  return trimmed
    .replace(/^['"`(]+/u, '')
    .replace(/[.,;:!?)'"`]+$/u, '')
    .replace(/:L?\d+(?:-L?\d+)?$/u, '');
}

const knownDirPrefixPattern = /^(?:\.{1,2}[/\\]|[/\\]|(?:src|app|lib|test|tests|scripts|docs|packages|config|governance|bin|cmd|pkg|internal|\.github|\.harness)[/\\])/iu;

function isInvalidPathToken(token, quoted) {
  if (!token || token === '/' || token === '\\' || /^https?:\/\//iu.test(token)) return true;
  // Token entre crases com espaço ainda é candidato (p/ diagnóstico fail-closed).
  return !quoted && /\s/u.test(token);
}

function matchesKnownPathSyntax(token) {
  // Dotfile é minúsculo (.env, .gitignore); .metodoCamelCase não é caminho.
  return /^\.[\p{Ll}\p{N}_-]+(?:\.[\p{Ll}\p{N}_-]+)*$/u.test(token)
    || knownFileExtensionPattern.test(token)
    || knownRootFilenamePattern.test(token);
}

function hasSlashPathHint(token, quoted) {
  if (!/[/\\]/u.test(token)) return false;
  return quoted || /[/\\]$/u.test(token) || knownDirPrefixPattern.test(token);
}

function looksLikePathCandidate(token, repositoryRoot, { quoted = false } = {}) {
  if (isInvalidPathToken(token, quoted)) return false;
  if (/^\.{2,}$/u.test(token)) return token === '..';
  if (matchesKnownPathSyntax(token) || hasSlashPathHint(token, quoted)) return true;
  return Boolean(repositoryRoot && existsSync(resolve(repositoryRoot, normalizeContractPathToken(token))));
}

function extractTargetSectionCandidates(line, repositoryRoot) {
  const candidates = [];
  const seen = new Set();
  const add = (raw, quoted) => {
    const cleaned = cleanPathToken(raw, quoted);
    if (!cleaned || seen.has(cleaned)) return;
    if (looksLikePathCandidate(cleaned, repositoryRoot, { quoted })) {
      seen.add(cleaned);
      candidates.push(cleaned);
    }
  };

  for (const match of line.matchAll(/`([^`\n]+)`/gu)) {
    add(match[1], true);
  }
  const withoutTicks = line.replace(/`[^`\n]+`/gu, ' ');
  for (const token of withoutTicks.split(/\s+/u)) {
    add(token, false);
  }
  return candidates;
}

function resolveAuthorizedCandidate(rawMatch, repositoryRoot, sourceRoots, effectiveProtected) {
  const normalized = normalizeContractPathToken(rawMatch);
  if (!normalized || normalized.endsWith('/') || !isValidContractPathToken(normalized)) return null;
  const resolvedPath = repositoryRoot
    ? normalizeRepoRelativePath(repositoryRoot, normalized)
    : normalized;
  if (!resolvedPath || !isEditableProductPath(resolvedPath, sourceRoots, effectiveProtected)) return null;
  if (sourceRoots.includes(resolvedPath)) return null;
  return resolvedPath;
}

function collectAuthorizedPathsFromLine(line, ctx) {
  if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) return;
  for (const match of scanContractPathMatches(line, ctx.sourceRoots)) {
    if (match.invalid) continue;
    const resolvedPath = resolveAuthorizedCandidate(match.path, ctx.repositoryRoot, ctx.sourceRoots, ctx.effectiveProtected);
    if (!resolvedPath) continue;
    ctx.authorized.add(resolvedPath);
    if (isNewAdjacent(line, match.index, match.end, match.taggedNew)) ctx.newPaths.add(resolvedPath);
  }
}

/**
 * Extrai os caminhos autorizados declarados na seção de arquivos do contract.md,
 * usando estritamente as mesmas raízes de produto de guard-path e check.
 * @param {string} markdown
 * @param {string[]} [sourceRoots]
 * @param {string | null} [repositoryRoot]
 * @param {string[] | null} [protectedPaths]
 */
export function extractAuthorizedPaths(markdown, sourceRoots = ['src', 'app', 'lib'], repositoryRoot = null, protectedPaths = null) {
  const sections = splitMarkdownSections(markdown);
  const targetLines = extractTargetSection(sections);
  const authorized = new Set();
  const newPaths = new Set();
  const effectiveProtected = protectedPaths ?? (repositoryRoot ? loadProjectConfig(repositoryRoot).protectedPaths : []);

  if (!buildContractPathSource(sourceRoots)) return { authorizedPaths: [], newPaths: [] };
  const ctx = { repositoryRoot, sourceRoots, effectiveProtected, authorized, newPaths };

  const linesToScan = targetLines !== null ? targetLines : markdown.split('\n');
  for (const line of linesToScan) {
    collectAuthorizedPathsFromLine(line, ctx);
  }

  return {
    authorizedPaths: [...authorized].sort(),
    newPaths: [...newPaths].sort(),
  };
}

function assertInsideRepo(repositoryRoot, relPath) {
  const checked = resolveSafePathInRoot(relPath, repositoryRoot);
  return checked.ok ? checked.canonicalPath : null;
}

/**
 * @param {any} jsonSource
 * @returns {{ status: string, text: string | null, source?: string, data?: any, linePointers?: any, jsonPath?: string, diagnostics?: any[] }}
 */
function readJsonSafeContractText(jsonSource) {
  if (jsonSource.status === 'OK') {
    return {
      status: 'OK',
      text: typeof jsonSource.markdown === 'string' ? jsonSource.markdown : '',
      source: 'json',
      data: jsonSource.data,
      linePointers: jsonSource.linePointers,
      jsonPath: jsonSource.jsonPath,
    };
  }
  if (jsonSource.status === 'MISSING') return { status: 'MISSING', text: null };
  if (jsonSource.status === 'INVALID') return { status: 'INVALID_JSON', text: null, diagnostics: jsonSource.diagnostics ?? [] };
  return { status: 'SYMLINK_OR_INVALID', text: null };
}

/**
 * @param {string} contractPath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number | undefined }} [options]
 * @returns {{ status: string, text: string | null, source?: string, data?: any, linePointers?: any, jsonPath?: string, diagnostics?: any[] }}
 */
export function readSafeContractText(contractPath, { repositoryRoot = undefined, maxBytes = defaultMaxSafeReadBytes } = {}) {
  const jsonSource = readContractJsonSource(contractPath, { repositoryRoot, maxBytes });
  if (jsonSource.mode === 'json') return readJsonSafeContractText(jsonSource);
  const readRes = readSafeUtf8Text(contractPath, { repositoryRoot, maxBytes });
  if (readRes.status === 'MISSING') {
    return { status: 'MISSING', text: null };
  }
  if (readRes.status !== 'OK' || readRes.text === null) {
    return { status: 'SYMLINK_OR_INVALID', text: null };
  }
  return { status: 'OK', text: readRes.text.replace(/\r\n?/gu, '\n'), source: 'markdown' };
}

function listProductTestPaths(repositoryRoot, sourceRoots, protectedPaths = []) {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      const rel = relative(repositoryRoot, full).replaceAll(sep, '/');
      if (isProtectedPath(rel, protectedPaths)) continue;
      if (e.isDirectory()) { if (!ignoredScanDirs.has(e.name)) walk(full); }
      else if (e.isFile() && isProductTestPath(rel)) out.push(rel);
    }
  };
  for (const root of sourceRoots) walk(resolve(repositoryRoot, root));
  return out.sort();
}

function findExistingNewFilePath(repositoryRoot, rawMatch, warned) {
  const refPath = normalizeContractPathToken(rawMatch);
  if (!refPath || refPath.endsWith('/')) return null;
  const norm = normalizeRepoRelativePath(repositoryRoot, refPath);
  if (!norm || warned.has(norm)) return null;
  const abs = assertInsideRepo(repositoryRoot, norm);
  return abs && existsSync(abs) ? norm : null;
}

function collectExistingNewFileWarnings(repositoryRoot, targetLines, sourceRoots) {
  const out = [];
  if (!targetLines || !buildContractPathSource(sourceRoots)) return out;

  const warned = new Set();
  for (const line of targetLines) {
    if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) continue;
    for (const match of scanContractPathMatches(line, sourceRoots)) {
      if (match.invalid || !isNewAdjacent(line, match.index, match.end, match.taggedNew)) continue;
      const existingPath = findExistingNewFilePath(repositoryRoot, match.path, warned);
      if (existingPath) {
        warned.add(existingPath);
        out.push(`Arquivo marcado como [novo] em ## Arquivos já existe no disco: \`${existingPath}\` (remova [novo] se for edição ou verifique para não sobrescrever).`);
      }
    }
  }
  return out;
}

function collectMissingTestWarnings(repositoryRoot, authorizedPaths, sourceRoots, protectedPaths) {
  const out = [];
  const execProd = authorizedPaths.filter((p) => executableCodeExtensionPattern.test(p) && !isProductTestPath(p));
  if (execProd.length === 0 || authorizedPaths.some(isProductTestPath)) return out;
  const existingTests = listProductTestPaths(repositoryRoot, sourceRoots, protectedPaths);
  if (existingTests.length === 0) return out;

  const stems = new Set(execProd.flatMap((p) => {
    const stem = basename(p, extname(p)).toLowerCase();
    const parent = basename(dirname(p)).toLowerCase();
    return parent && parent !== '.' ? [stem, `${parent}.${stem}`] : [stem];
  }));
  const related = existingTests.filter((tp) => !isPathCovered(tp, authorizedPaths)
    && stems.has((extractTestFileStem(tp) ?? '').toLowerCase()));
  if (related.length > 0) {
    out.push(`Teste(s) relacionado(s) fora do diretório de produção não listado(s) em authorizedFiles: ${related.slice(0, 4).map((p) => `\`${p}\``).join(', ')} — inclua em authorizedFiles para evitar bloqueio no guard-path.`);
  } else if (existingTests.every((tp) => separateTestDirPattern.test(tp))) {
    out.push('Nenhum arquivo de teste listado em authorizedFiles; este repositório concentra testes em diretório separado (fora da cobertura automática de testes companheiros) — inclua o arquivo *.test.* alvo para evitar bloqueio no guard-path.');
  }
  return out;
}

function collectContractPreflightWarnings({ repositoryRoot, targetLines, authorizedPaths, sourceRoots, protectedPaths }) {
  return [
    ...collectExistingNewFileWarnings(repositoryRoot, targetLines, sourceRoots),
    ...collectMissingTestWarnings(repositoryRoot, authorizedPaths, sourceRoots, protectedPaths),
  ];
}

function makeEarlyContractFailure(code, message, contractPath) {
  const diag = buildContractDiagnostic(code, { message, evidence: { file: contractPath } });
  return {
    ok: false,
    markdown: '',
    jsonSource: null,
    earlyResult: {
      ok: false,
      failureCode: code,
      errors: [diag.message],
      diagnostics: [diag],
      warnings: [],
      authorizedPaths: [],
      contractSemanticDigest: null,
      workspaceFreshness: 'NO_CONTRACT',
    },
  };
}

/**
 * @param {string} contractPath
 * @param {any} jsonSource
 * @returns {{ ok: boolean, markdown: string, jsonSource: any, earlyResult: any }}
 */
function readJsonContractInput(contractPath, jsonSource) {
  if (jsonSource.status === 'MISSING') {
    return makeEarlyContractFailure('CONTRACT_MISSING', `Contrato não encontrado em ${jsonSource.jsonPath ?? contractPath}`, contractPath);
  }
  if (jsonSource.status === 'UNSAFE') {
    return makeEarlyContractFailure('CONTRACT_UNSAFE', 'Contrato não pode ser symlink ou não-arquivo.', contractPath);
  }
  if (jsonSource.status === 'INVALID') {
    const diagnostics = Array.isArray(jsonSource.diagnostics) ? jsonSource.diagnostics : [];
    return {
      ok: false,
      markdown: '',
      jsonSource: null,
      earlyResult: {
        ok: false,
        failureCode: diagnostics[0]?.code ?? 'CONTRACT_INVALID',
        errors: diagnostics.map((d) => d.message),
        diagnostics,
        warnings: [],
        authorizedPaths: [],
        contractSemanticDigest: null,
        workspaceFreshness: 'NO_CONTRACT',
        contractSource: 'json',
        contractJsonPath: jsonSource.jsonPath ?? null,
      },
    };
  }
  const markdown = typeof jsonSource.markdown === 'string' ? jsonSource.markdown : '';
  if (markdown.trim().length === 0) {
    return makeEarlyContractFailure('CONTRACT_EMPTY', 'Contrato está vazio.', contractPath);
  }
  return { ok: true, markdown, jsonSource, earlyResult: null };
}

/**
 * @param {string} contractPath
 * @param {string} repositoryRoot
 * @returns {{ ok: boolean, markdown: string, jsonSource: any, earlyResult: any }}
 */
function readContractInputForVerification(contractPath, repositoryRoot) {
  const jsonSource = readContractJsonSource(contractPath, { repositoryRoot });
  if (jsonSource.mode === 'json') {
    return readJsonContractInput(contractPath, jsonSource);
  }
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return makeEarlyContractFailure('CONTRACT_MISSING', `Contrato não encontrado em ${contractPath}`, contractPath);
  }
  if (contractRead.status !== 'OK') {
    return makeEarlyContractFailure('CONTRACT_UNSAFE', 'Contrato não pode ser symlink ou não-arquivo.', contractPath);
  }
  const markdown = contractRead.text ?? '';
  if (markdown.trim().length === 0) {
    return makeEarlyContractFailure('CONTRACT_EMPTY', 'Contrato está vazio.', contractPath);
  }
  return { ok: true, markdown, jsonSource: null, earlyResult: null };
}

function validateRequiredContractStructure(sections, markdown, lines, diagnostics) {
  const headings = sections.map((s) => s.heading);
  const hasScope = headings.some((h) => scopeHeadingPattern.test(h) && !outOfScopeHeadingPattern.test(h));
  const targetLines = extractTargetSection(sections);
  const hasFiles = targetLines !== null;
  const hasCasesHeading = collectSectionLines(sections, casesHeadingPattern) !== null;

  if (!hasScope) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_MISSING_SECTION', {
      message: 'Seção obrigatória ausente: Escopo (ou Objetivo).',
      evidence: { section: CONTRACT_SECTIONS.scope.title },
    }));
  }
  if (!hasFiles) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_MISSING_SECTION', {
      message: 'Seção obrigatória ausente: Arquivos-alvo (ex.: "## Arquivos").',
      evidence: { section: CONTRACT_SECTIONS.files.title },
    }));
  }
  if (!hasCasesHeading) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_MISSING_SECTION', {
      message: 'Seção obrigatória ausente: Casos de prova (Dado / Quando / Então).',
      evidence: { section: CONTRACT_SECTIONS.cases.title },
    }));
  }

  const completeScenarios = countContractScenarios(markdown);
  if (completeScenarios < 2) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_INSUFFICIENT_SCENARIOS', {
      message: `Exige ao menos 2 cenários completos Dado:/Quando:/Então: (sucesso e falha/limite; use rótulos com ":" em linhas separadas, ex.: "- Dado: ... / - Quando: ... / - Então: ..."); encontrados: ${completeScenarios}.`,
      evidence: { section: CONTRACT_SECTIONS.cases.title },
    }));
  }
  const scenarioIds = extractScenarioIds(markdown);
  if (completeScenarios > 0 && scenarioIds.length < completeScenarios) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_MISSING_SCENARIO_IDS', {
      message: `Exige ao menos 1 ID único AC-* por cenário em Casos de prova (${completeScenarios} cenário(s), ${scenarioIds.length} ID(s) AC-* encontrados).`,
      evidence: { section: CONTRACT_SECTIONS.cases.title },
    }));
  }

  lines.forEach((line, idx) => {
    if (hasPendingMarker(line)) {
      const token = line.trim().slice(0, 80);
      diagnostics.push(buildContractDiagnostic('CONTRACT_PENDING_MARKER', {
        message: `Marcador pendente encontrado em contract.md:L${idx + 1}: "${token}"`,
        evidence: { file: '.harness/runtime/contract.md', line: idx + 1, token },
      }));
    }
  });
  return { targetLines, hasFiles, completeScenarios };
}

function validateTargetCandidateBoundary(candidate, repositoryRoot, effectiveRoots, protectedPaths) {
  const token = normalizeContractPathToken(trimUnquotedPathMatch(candidate).path);
  if (!token.startsWith('/') && !isValidContractPathToken(token)) {
    return buildContractDiagnostic('CONTRACT_INVALID', {
      message: `Caminho inválido na seção de arquivos (charset não suportado, sem truncar): "${candidate}"`,
      evidence: { section: CONTRACT_SECTIONS.files.title, token: candidate },
    });
  }
  if (token.endsWith('/')) {
    const normalizedDir = normalizeRepoRelativePath(repositoryRoot, token.slice(0, -1));
    if (!normalizedDir || !isEditableProductPath(normalizedDir, effectiveRoots, protectedPaths)) {
      return buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
        message: `Arquivo fora da fronteira de produto (${sourceRootsLabel(effectiveRoots)}) na seção de arquivos: "${candidate}"`,
        evidence: { section: CONTRACT_SECTIONS.files.title, token: candidate },
      });
    }
    return buildContractDiagnostic('CONTRACT_GENERIC_DIRECTORY', {
      message: `Diretório genérico não permitido na seção de arquivos (liste arquivos específicos em ${sourceRootsLabel(effectiveRoots)}): "${candidate}"`,
      evidence: { section: CONTRACT_SECTIONS.files.title, token: candidate },
    });
  }
  const normalized = normalizeRepoRelativePath(repositoryRoot, token);
  if (!normalized || !isEditableProductPath(normalized, effectiveRoots, protectedPaths) || effectiveRoots.includes(normalized)) {
    return buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
      message: `Arquivo fora da fronteira de produto (${sourceRootsLabel(effectiveRoots)}) na seção de arquivos: "${candidate}"`,
      evidence: { section: CONTRACT_SECTIONS.files.title, token: candidate },
    });
  }
  return null;
}

function validateTargetSectionBoundaries(targetLines, repositoryRoot, effectiveRoots, protectedPaths) {
  const diagnostics = [];
  if (!targetLines) return diagnostics;
  for (const line of targetLines) {
    if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) continue;
    if (forbiddenPathPattern.test(line)) {
      const token = line.trim().slice(0, 80);
      diagnostics.push(buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
        message: `Violação de fronteira na seção de arquivos: "${token}"`,
        evidence: { section: CONTRACT_SECTIONS.files.title, token },
      }));
      continue;
    }
    for (const candidate of extractTargetSectionCandidates(line, repositoryRoot)) {
      const boundaryDiag = validateTargetCandidateBoundary(candidate, repositoryRoot, effectiveRoots, protectedPaths);
      if (boundaryDiag) diagnostics.push(boundaryDiag);
    }
  }
  return diagnostics;
}

function validateSymbolInWholeFile({ repositoryRoot, refPath, absPath, line, lineNum, match, fileTextCache, symbolCache }) {
  const symMatch = line.slice(0, match.index).match(symbolBeforeRefPattern);
  if (!symMatch) return null;
  const symbolName = symMatch[1];
  if (!fileTextCache.has(refPath)) {
    const readRes = readSafeUtf8Text(absPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
    if (readRes.status !== 'OK' || readRes.text === null) {
      return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
        message: `Referência aponta para symlink ou não-arquivo em contract.md:L${lineNum}: ${refPath}`,
        evidence: { file: refPath, line: lineNum, token: refPath },
      });
    }
    fileTextCache.set(refPath, readRes.text);
  }
  const fileText = fileTextCache.get(refPath);
  const symRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(symbolName)}(?![A-Za-z0-9_$])`, 'u');
  if (symRe.test(fileText)) return null;

  if (!symbolCache.has(refPath)) {
    symbolCache.set(refPath, extractFileSymbols(refPath, fileText));
  }
  if (symbolCache.get(refPath).some((s) => s.name === symbolName)) return null;
  return buildContractDiagnostic('CONTRACT_SYMBOL_NOT_FOUND', {
    message: `Símbolo '${symbolName}' não encontrado em ${refPath} (contract.md:L${lineNum})`,
    evidence: { file: refPath, line: lineNum, symbol: symbolName, token: symbolName },
  });
}

function validateDirectoryRef(refPath, ctx) {
  const absDir = assertInsideRepo(ctx.repositoryRoot, refPath);
  if (!absDir) {
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message: `Caminho inválido fora do repositório em contract.md:L${ctx.lineNum}: ${refPath}`,
      evidence: { file: refPath, line: ctx.lineNum, token: refPath },
    });
  }
  if (!existsSync(absDir) && !ctx.matchIsNew) {
    return buildContractDiagnostic('CONTRACT_MISSING_FILE_REF', {
      message: `Diretório inexistente citado em contract.md:L${ctx.lineNum}: ${refPath}`,
      evidence: { file: refPath, line: ctx.lineNum, token: refPath },
    });
  }
  return null;
}

function validateExistingFileRef(refPath, absPath, match, ctx) {
  const stats = lstatSync(absPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message: `Referência aponta para symlink ou não-arquivo em contract.md:L${ctx.lineNum}: ${refPath}`,
      evidence: { file: refPath, line: ctx.lineNum, token: refPath },
    });
  }
  return validateSymbolInWholeFile({
    repositoryRoot: ctx.repositoryRoot,
    refPath,
    absPath,
    line: ctx.line,
    lineNum: ctx.lineNum,
    match,
    fileTextCache: ctx.fileTextCache,
    symbolCache: ctx.symbolCache,
  });
}

function validateSingleFileRef(match, ctx) {
  const refPath = normalizeContractPathToken(match.path);
  if (!refPath || ctx.bareRootSet.has(refPath)) return null;
  if (match.invalid) {
    return buildContractDiagnostic('CONTRACT_INVALID', {
      message: `Caminho inválido citado em contract.md:L${ctx.lineNum} (charset não suportado, sem truncar): ${match.path}`,
      evidence: { file: match.path, line: ctx.lineNum, token: match.path },
    });
  }
  ctx.matchIsNew = isNewAdjacent(ctx.line, match.index, match.end, match.taggedNew) || ctx.newPathSet.has(refPath);
  if (refPath.endsWith('/')) return validateDirectoryRef(refPath, ctx);

  const resolved = resolveSafePathInRoot(refPath, ctx.repositoryRoot);
  if (!resolved.ok || !resolved.canonicalPath) {
    const message = resolved.reason === 'symlink_leaf' || resolved.reason === 'symlink_ancestor'
      ? `Referência aponta para symlink ou não-arquivo em contract.md:L${ctx.lineNum}: ${refPath}`
      : `Caminho inválido fora do repositório em contract.md:L${ctx.lineNum}: ${refPath}`;
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message,
      evidence: { file: refPath, line: ctx.lineNum, token: refPath },
    });
  }
  const absPath = resolved.canonicalPath;
  if (!existsSync(absPath)) {
    if (!ctx.matchIsNew) {
      return buildContractDiagnostic('CONTRACT_MISSING_FILE_REF', {
        message: `Arquivo inexistente sem marcação [novo] em contract.md:L${ctx.lineNum}: ${refPath}`,
        evidence: { file: refPath, line: ctx.lineNum, token: refPath },
      });
    }
    return null;
  }
  return validateExistingFileRef(refPath, absPath, match, ctx);
}

function updateOutOfScopeTracking(line, activeFence, state) {
  if (activeFence !== null) return state;
  const hm = line.match(/^(#{1,6})\s+(.+)$/u);
  if (!hm || !hm[1] || !hm[2]) return state;
  const level = hm[1].length;
  if (outOfScopeHeadingPattern.test(hm[2].trim())) return { active: true, level };
  if (state.active && level <= state.level) return { active: false, level: 0 };
  return state;
}

function validateContractFileAndSymbolRefs({ repositoryRoot, lines, effectiveRoots, newPaths }) {
  const diagnostics = [];
  const newPathSet = new Set(newPaths);
  const fileTextCache = new Map();
  const symbolCache = new Map();
  const refRoots = effectiveRoots.includes('.')
    ? ['.']
    : [...new Set([...effectiveRoots, 'src', 'app', 'lib'])];
  const bareRootSet = new Set(refRoots.map((r) => `${r}/`));

  let activeFence = null;
  let outOfScope = { active: false, level: 0 };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fence = updateFenceState(line, activeFence);
    activeFence = fence.activeFence;
    outOfScope = updateOutOfScopeTracking(line, activeFence, outOfScope);
    if (outOfScope.active || outOfScopeLinePattern.test(line)) continue;

    const ctx = {
      repositoryRoot, line, lineNum: i + 1, matchIsNew: false, bareRootSet, newPathSet, fileTextCache, symbolCache,
    };
    for (const match of scanContractPathMatches(line, refRoots)) {
      const diag = validateSingleFileRef(match, ctx);
      if (diag) diagnostics.push(diag);
    }
  }
  return diagnostics;
}

function collectAuthorizedPathLineCounts(repositoryRoot, authorizedPaths) {
  const counts = {};
  for (const relPath of authorizedPaths) {
    const readRes = readSafeUtf8Text(relPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
    counts[relPath] = readRes.status === 'OK' && readRes.text !== null
      ? readRes.text.split('\n').length
      : null;
  }
  return counts;
}

function collectArchitectureRuleDiagnostics(repositoryRoot, markdown) {
  const archRules = loadArchitectureRulesOrNull(repositoryRoot);
  const messages = archRules === null
    ? ['ARCHITECTURE.md inválido, symlink ou acima do limite seguro.']
    : findContractArchitectureViolations(archRules, markdown);
  return messages.map((message) => buildContractDiagnostic('CONTRACT_ARCHITECTURE_VIOLATION', {
    message,
    evidence: { file: 'ARCHITECTURE.md' },
  }));
}

function buildVerifyContractResult({
  diagnostics, jsonSource, warnings, authorizedPaths, repositoryRoot, scenarioCount, riskEval, markdown, sourceRoots, freshness,
}) {
  const finalDiagnostics = jsonSource
    ? annotateDiagnosticsWithJsonPointers(diagnostics, jsonSource)
    : diagnostics;
  return {
    ok: finalDiagnostics.length === 0,
    errors: finalDiagnostics.map((d) => d.message),
    diagnostics: finalDiagnostics,
    warnings,
    authorizedPaths,
    authorizedPathLineCounts: collectAuthorizedPathLineCounts(repositoryRoot, authorizedPaths),
    scenarioCount,
    risk: riskEval.risk,
    declaredRisk: riskEval.declaredRisk,
    inferredRisk: riskEval.inferredRisk,
    riskSignals: riskEval.signals,
    contractText: markdown,
    contractSemanticDigest: computeContractSemanticDigest(markdown),
    sourceRoots,
    workspaceFreshness: freshness.workspaceFreshness,
    contractSource: jsonSource ? 'json' : 'markdown',
    contractJsonPath: jsonSource ? (jsonSource.jsonPath ?? null) : null,
  };
}

function resolveVerifyInput({ contractPath, repositoryRoot, preReadText, contractSource }) {
  if (typeof preReadText !== 'string') {
    return readContractInputForVerification(contractPath, repositoryRoot);
  }
  return {
    markdown: preReadText,
    jsonSource: contractSource === 'json' ? { mode: 'json' } : null,
    // makeEarlyContractFailure devolve o envelope de entrada; earlyResult é o
    // resultado interno (com errors/diagnostics), nunca o envelope aninhado.
    earlyResult: preReadText.trim().length === 0
      ? makeEarlyContractFailure('CONTRACT_EMPTY', 'Contrato está vazio.', contractPath).earlyResult
      : null,
  };
}

/**
 * Verificação puramente mecânica do contract.md (0 tokens):
 * - seções mínimas obrigatórias + casos Dado/Quando/Então;
 * - zero marcadores pendentes ([PENDENTE], PENDING_Q*, TBD, TODO);
 * - fronteira unificada com guard-path e check (somente arquivos dentro de effectiveRoots em ## Arquivos);
 * - existência física de arquivos e símbolos no arquivo inteiro (salvo skipFileLineChecks).
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   expectedSnapshotDigest?: string | null,
 *   sourceRoots?: string[] | null,
 *   skipFileLineChecks?: boolean,
 *   contractText?: string | null,
 *   contractSource?: string | null,
 * }} options
 */
export function verifyContractMarkdown({
  repositoryRoot,
  contractPath,
  expectedSnapshotDigest = null,
  sourceRoots = null,
  skipFileLineChecks = false,
  contractText: preReadText = null,
  contractSource = null,
}) {
  const input = resolveVerifyInput({ contractPath, repositoryRoot, preReadText, contractSource });
  if (input.earlyResult) return input.earlyResult;

  const { markdown, jsonSource } = input;
  const diagnostics = [];
  const warnings = [];
  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const projectConfig = loadProjectConfig(repositoryRoot);
  const protectedPaths = projectConfig.protectedPaths;
  const sections = splitMarkdownSections(markdown);
  const lines = markdown.split('\n');

  const { targetLines, hasFiles, completeScenarios } = validateRequiredContractStructure(sections, markdown, lines, diagnostics);
  diagnostics.push(...validateTargetSectionBoundaries(targetLines, repositoryRoot, effectiveRoots, protectedPaths));

  const { authorizedPaths, newPaths } = extractAuthorizedPaths(markdown, effectiveRoots, repositoryRoot, protectedPaths);
  if (hasFiles && authorizedPaths.length === 0) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_EMPTY_FILES', {
      message: `Seção de arquivos não declara nenhum caminho autorizado dentro da fronteira (${sourceRootsLabel(effectiveRoots)}).`,
      evidence: { section: CONTRACT_SECTIONS.files.title },
    }));
  }

  if (!skipFileLineChecks) {
    diagnostics.push(...validateContractFileAndSymbolRefs({ repositoryRoot, lines, effectiveRoots, newPaths }));
    warnings.push(...collectContractPreflightWarnings({
      repositoryRoot, targetLines, authorizedPaths, sourceRoots: effectiveRoots, protectedPaths,
    }));
  }

  const riskEval = evaluateEffectiveContractRisk({
    markdown,
    authorizedPaths,
    repositoryRoot,
    sensitivePaths: projectConfig.sensitivePaths,
  });
  if (riskEval.error) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_INVALID_RISK', {
      message: riskEval.error,
      evidence: { section: CONTRACT_SECTIONS.decisions.title },
    }));
  }
  if (riskEval.elevated) {
    const signalCodes = riskEval.signals.map((signal) => signal.code).join(', ');
    warnings.push(`Risco efetivo elevado automaticamente de normal para high por sinais determinísticos (${signalCodes}); revisão independente S4.1 obrigatória.`);
  }
  diagnostics.push(...collectArchitectureRuleDiagnostics(repositoryRoot, markdown));

  const freshness = inspectWorkspaceFreshness(repositoryRoot, expectedSnapshotDigest);
  appendFreshnessWarning(warnings, freshness);

  return buildVerifyContractResult({
    diagnostics,
    jsonSource,
    warnings,
    authorizedPaths,
    repositoryRoot,
    scenarioCount: completeScenarios,
    riskEval,
    markdown,
    sourceRoots: effectiveRoots,
    freshness,
  });
}

const architectureErrorPattern = /^(?:Violação de [A-Z0-9_-]+ em contract\.md:|ARCHITECTURE\.md inválido)/u;

function classifyFromDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return null;
  if (diagnostics.some((d) => d?.code === 'CONTRACT_ARCHITECTURE_VIOLATION')) {
    return 'CONTRACT_ARCHITECTURE_VIOLATION';
  }
  const firstCode = diagnostics[0]?.code;
  return typeof firstCode === 'string' && firstCode.length > 0 ? firstCode : null;
}

/**
 * @param {any} result
 * @param {string | null} [explicitCode]
 */
function classifyContractFailureCode(result, explicitCode = null) {
  const candidate = explicitCode ?? result?.failureCode ?? null;
  if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  const fromDiag = classifyFromDiagnostics(result?.diagnostics);
  if (fromDiag) return fromDiag;
  const errors = normalizeArray(result?.errors);
  if (errors.some((e) => typeof e === 'string' && architectureErrorPattern.test(e))) {
    return 'CONTRACT_ARCHITECTURE_VIOLATION';
  }
  return 'CONTRACT_INVALID';
}

function resolveOutcomeCode(result, dryRun, code) {
  if (result?.ok) return dryRun ? 'CONTRACT_DRY_RUN_PASS' : 'CONTRACT_VERIFIED';
  return classifyContractFailureCode(result, code);
}

function resolvePrimaryDiagnostic(diagnostics, resolvedCode) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return null;
  return diagnostics.find((d) => d?.code === resolvedCode) ?? diagnostics[0] ?? null;
}

function normalizeArray(value) {
  return Array.isArray(value) ? value : [];
}

function resolveOutcomeRiskFields(data) {
  const risk = data.risk ?? null;
  return {
    risk,
    declaredRisk: data.declaredRisk ?? risk,
    inferredRisk: data.inferredRisk ?? null,
    riskSignals: normalizeArray(data.riskSignals),
  };
}

/**
 * Classifica o desfecho determinístico (`code` + `fixHint` + `diagnostics`) de `verify-contract`
 * para saída estruturada (`--json`) e remediação acionável na CLI.
 * @param {{ result?: any, dryRun?: boolean, code?: string | null }} [options]
 */
export function buildVerifyContractOutcome({ result = null, dryRun = false, code = null } = {}) {
  const data = result ?? {};
  const ok = Boolean(data.ok);
  const resolvedCode = resolveOutcomeCode(data, dryRun, code);
  const diagnostics = normalizeArray(data.diagnostics);
  const primaryDiagnostic = ok ? null : resolvePrimaryDiagnostic(diagnostics, resolvedCode);
  return {
    ok,
    dryRun: Boolean(dryRun),
    code: resolvedCode,
    fixHint: ok ? null : resolveContractFixHint(resolvedCode, primaryDiagnostic),
    errors: normalizeArray(data.errors),
    diagnostics,
    warnings: normalizeArray(data.warnings),
    authorizedPaths: normalizeArray(data.authorizedPaths),
    scenarioCount: Number.isInteger(data.scenarioCount) ? data.scenarioCount : 0,
    ...resolveOutcomeRiskFields(data),
    contractSemanticDigest: data.contractSemanticDigest ?? null,
    workspaceFreshness: data.workspaceFreshness ?? null,
  };
}
