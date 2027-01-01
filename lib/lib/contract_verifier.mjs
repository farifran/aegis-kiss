import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { computeArchitectureDigest, findContractArchitectureViolationDetails, loadArchitectureRulesOrNull } from './architecture_rules.mjs';
import { executableCodeExtensionPattern } from './ast_adapters.mjs';
import { compareCodeUnits, escapeRegex } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import {
  computeContractSemanticDigest,
  contractTextFields,
  readContractJsonSource,
} from './contract_json.mjs';
import {
  CONTRACT_STAMP_SCHEMA,
  REVIEW_STAMP_SCHEMA,
  buildContractDiagnostic,
  buildContractSealFlow as buildContractSealFlowFromManifest,
  resolveContractFixHint,
} from './protocol_manifest.mjs';
import {
  defaultMaxSafeReadBytes,
  readSafeJson,
  readSafeUtf8Text,
  removeSafePath,
  resolveSafePathInRoot,
  writeFileAtomicSafe,
} from './safe_fs.mjs';
import { execFileSyncResolved } from './spawn_command.mjs';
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

const forbiddenPathPattern = /(?:\/etc\/|\/proc\/|\/sys\/|~[/\\]|\.\.[/\\])/u;
const pendingMarkerCaseInsensitivePattern = /(?:\[\s*pendente\b|\bpending_q\d+\b|\btbd\b|\bfixme\b|\ba\s+definir\b|\btodo\s*:)/iu;
const pendingTodoCaseSensitivePattern = /\bTODO\b/u;
// A13: [novo] só marca o caminho adjacente (só separadores entre marcador e
// caminho, janela limitada); marcador em outra parte da linha não vaza.
const newMarkerSource = String.raw`(?:\[novo\]|\(novo\)|\[new\]|\(new\)|novo arquivo|arquivo novo|new file)`;
const adjacentNewAfterPattern = new RegExp(String.raw`^[\s` + '`' + String.raw`'")\],:;—–-]*${newMarkerSource}(?=$|[\s` + '`' + String.raw`'")\],:;.!?—–-])`, 'iu');
const adjacentNewBeforePattern = new RegExp(String.raw`(?:${newMarkerSource}|(?:^|[\s-])novo\s*:)[\s` + '`' + String.raw`'"([,:;—–-]*$`, 'iu');
const newTagSuffixPattern = /(?:\[novo\]|\(novo\)|\[new\]|\(new\))$/iu;
const knownFileExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|yml|yaml|toml|sh|bash|py|pyi|go|rs|sql|env|lock|txt|cfg|ini|css|html|xml)$/iu;
const separateTestDirPattern = /(?:^|\/)(?:tests?|__tests__)\//iu;
const ignoredScanDirs = new Set(ignoredDirectoryNames);
const gitShaPattern = /^[0-9a-f]{7,64}$/iu;
const symbolBeforeRefPattern = /`([A-Za-z_$][A-Za-z0-9_$]{2,})(?:[^`]*)`\s*\(\s*`?$/u;
const sha256HexPattern = /^[0-9a-f]{64}$/iu;

function contractReadFailure(contractRead, fail) {
  if (contractRead.status === 'MISSING') {
    return fail(`Sem contrato ativo; escreva .harness/runtime/decision.json, rode ${aegisCommand} apply e valide via ${aegisCommand} verify-contract.`, 'CONTRACT_MISSING');
  }
  return contractRead.status !== 'OK'
    ? fail(contractReadFailureReason(contractRead), contractRead.status === 'MD_ONLY' ? 'CONTRACT_MD_ONLY' : 'CONTRACT_INVALID')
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

function hasPendingMarker(text) {
  return pendingMarkerCaseInsensitivePattern.test(text) || pendingTodoCaseSensitivePattern.test(text);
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
    const out = execFileSyncResolved('git', ['rev-parse', '--verify', 'HEAD'], {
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
    return String.raw`${dotPrefix}(?:${pathSegmentSource}(?:${pathSeparatorSource}${pathSegmentSource})+(?:${pathSeparatorSource})?|${pathSegmentSource}\.${pathSegmentSource})`;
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
 * @returns {Array<{ path: string, index: number, end: number, taggedNew: boolean, invalid: boolean, quoted: boolean }>}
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
        quoted: true,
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
      quoted: false,
      invalid: hasTruncatingContinuation(line, end) || !isValidContractPathToken(normalizeContractPathToken(path)),
    });
  }
  return matches.sort((a, b) => a.index - b.index);
}


/**
 * Lê o contrato cuja única fonte é JSON. Um alvo `.md` resolve para o
 * `contract.json` irmão e devolve o render como evidência (`text`);
 * `.md` sem JSON irmão retorna `MD_ONLY` (rejeitado, nunca parseado).
 * @param {string} contractPath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number | undefined }} [options]
 * @returns {{ status: string, text: string | null, data: any, jsonPath: string | null, diagnostics?: any[] }}
 */
export function readSafeContract(contractPath, { repositoryRoot = undefined, maxBytes = defaultMaxSafeReadBytes } = {}) {
  const source = readContractJsonSource(contractPath, { repositoryRoot, maxBytes });
  if (source.status === 'OK') {
    return { status: 'OK', text: source.markdown ?? '', data: source.data, jsonPath: source.jsonPath };
  }
  if (source.status === 'INVALID') {
    return { status: 'INVALID_JSON', text: null, data: null, jsonPath: source.jsonPath, diagnostics: source.diagnostics ?? [] };
  }
  if (source.status === 'UNSAFE') return { status: 'SYMLINK_OR_INVALID', text: null, data: null, jsonPath: source.jsonPath };
  return { status: source.status, text: null, data: null, jsonPath: source.jsonPath };
}

function contractReadFailureReason(contractRead) {
  if (contractRead.status === 'MD_ONLY') {
    return `contract.md sem contract.json não é contrato (render somente leitura); escreva .harness/runtime/decision.json e rode ${aegisCommand} apply.`;
  }
  if (contractRead.status === 'UNSUPPORTED') {
    return 'Contrato deve ser JSON (.json); Markdown é só o render somente leitura de contract.json.';
  }
  if (contractRead.status === 'INVALID_JSON') {
    const first = contractRead.diagnostics?.[0]?.message;
    return first ? `contrato inválido: ${first}` : 'contrato inválido, symlink ou fora do repositório.';
  }
  return 'contrato inválido, symlink ou fora do repositório.';
}

/** @param {any} data */
export function scenarioIdsFromData(data) {
  return (Array.isArray(data?.scenarios) ? data.scenarios : [])
    .map((scenario) => String(scenario?.id ?? '').toUpperCase())
    .filter(Boolean);
}

function normalizeRiskPathToken(raw) {
  const cleaned = String(raw ?? '').trim()
    .replace(/^['"`(]+/u, '')
    .replace(/[.,;:!?)'"`]+$/u, '')
    .replace(/:L?\d+(?:-L?\d+)?$/u, '');
  return normalizeContractPathToken(trimUnquotedPathMatch(cleaned).path);
}

function resolveEffectiveProtectedPaths(protectedPaths, repositoryRoot) {
  return protectedPaths ?? (repositoryRoot ? loadProjectConfig(repositoryRoot).protectedPaths : []);
}

function authorizedFileEntries(data) {
  return Array.isArray(data?.authorizedFiles) ? data.authorizedFiles : [];
}

function normalizedAuthorizedPath(file, { sourceRoots, repositoryRoot, effectiveProtected }) {
  const token = normalizeContractPathToken(String(file?.path ?? ''));
  if (!token || token.endsWith('/') || (!token.startsWith('/') && !isValidContractPathToken(token))) return null;
  const normalized = repositoryRoot
    ? normalizeRepoRelativePath(repositoryRoot, token)
    : token;
  if (!normalized || sourceRoots.includes(normalized)) return null;
  return isEditableProductPath(normalized, sourceRoots, effectiveProtected) ? normalized : null;
}

/**
 * Caminhos autorizados derivados de `authorizedFiles` do JSON, filtrados
 * pela mesma fronteira de produto de guard-path e check.
 * @param {any} data
 * @param {string[]} [sourceRoots]
 * @param {string | null} [repositoryRoot]
 * @param {string[] | null} [protectedPaths]
 * @returns {{ authorizedPaths: string[], newPaths: string[] }}
 */
export function authorizedPathsFromData(data, sourceRoots = ['src', 'app', 'lib'], repositoryRoot = null, protectedPaths = null) {
  const effectiveProtected = resolveEffectiveProtectedPaths(protectedPaths, repositoryRoot);
  const authorized = new Set();
  const newPaths = new Set();
  for (const file of authorizedFileEntries(data)) {
    const normalized = normalizedAuthorizedPath(file, { sourceRoots, repositoryRoot, effectiveProtected });
    if (!normalized) continue;
    authorized.add(normalized);
    if (file?.isNew === true) newPaths.add(normalized);
  }
  return { authorizedPaths: [...authorized].sort(), newPaths: [...newPaths].sort() };
}

const manifestOrLockfilePattern = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?)$/iu;
const governancePathPattern = /(?:^|\/)ARCHITECTURE\.md$|^\.harness\/config(?:\/|$)/iu;
const acRetirementDirectivePattern = /\bAposenta(?:r)?\s+(AC-\d+(?:-\d+)?)\s*[:—-]\s*\S/iu;

function collectInferredRiskSignals({ data, paths, effectiveSensitivePaths, maxNormalAuthorizedFiles }) {
  /** @type {Array<{ code: string, reason: string }>} */
  const signals = [];
  const tokens = (Array.isArray(data?.authorizedFiles) ? data.authorizedFiles : [])
    .map((file) => normalizeRiskPathToken(file?.path))
    .filter(Boolean);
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
  if (contractTextFields(data).some(({ text }) => acRetirementDirectivePattern.test(text))) {
    signals.push({ code: 'TEST_RETIREMENT_OR_REMOVAL', reason: 'Aposentadoria de cenário AC-* detectada no contrato.' });
  }
  const fanoutLimit = Number.isInteger(maxNormalAuthorizedFiles) && maxNormalAuthorizedFiles > 0 ? maxNormalAuthorizedFiles : 10;
  if (paths.length > fanoutLimit) {
    signals.push({ code: 'HIGH_FANOUT_SCOPE', reason: `Escopo de alto fan-out: ${paths.length} arquivos autorizados (limite normal: ${fanoutLimit}).` });
  }
  return signals.sort((a, b) => compareCodeUnits(a.code, b.code) || compareCodeUnits(a.reason, b.reason));
}

function resolveEffectiveSensitivePaths(sensitivePaths, projectConfig) {
  return Array.isArray(sensitivePaths)
    ? sensitivePaths
    : (projectConfig?.sensitivePaths ?? []);
}

function resolveRiskPaths({ data, authorizedPaths, repositoryRoot, projectConfig }) {
  return authorizedPaths !== undefined
    ? [...new Set([...authorizedPaths].map(normalizeRiskPathToken).filter(Boolean))].sort(compareCodeUnits)
    : authorizedPathsFromData(
      data,
      repositoryRoot ? resolveSourceRoots(repositoryRoot) : ['src', 'app', 'lib'],
      repositoryRoot,
      projectConfig?.protectedPaths ?? [],
    ).authorizedPaths;
}

/** @param {'normal' | 'high'} declaredRisk @param {Array<{ code: string, reason: string }>} signals @returns {{ risk: 'normal' | 'high', declaredRisk: 'normal' | 'high', inferredRisk: 'normal' | 'high', elevated: boolean, signals: Array<{ code: string, reason: string }>, error: null }} */
function buildEffectiveRiskResult(declaredRisk, signals) {
  const inferredRisk = signals.length > 0 ? 'high' : 'normal';
  const risk = declaredRisk === 'high' || inferredRisk === 'high' ? 'high' : 'normal';
  return {
    risk,
    declaredRisk,
    inferredRisk,
    elevated: declaredRisk !== 'high' && risk === 'high',
    signals,
    error: null,
  };
}

/**
 * Risco efetivo (`max(declarado, inferido)`) a partir dos dados JSON:
 * `risk` declarado + sinais determinísticos sobre `authorizedFiles`/textos.
 * @param {{
 *   data: any,
 *   authorizedPaths?: Iterable<string>,
 *   repositoryRoot?: string | null,
 *   sensitivePaths?: string[] | null,
 *   maxNormalAuthorizedFiles?: number,
 * }} options
 * @returns {{ risk: 'normal' | 'high', declaredRisk: 'normal' | 'high', inferredRisk: 'normal' | 'high', elevated: boolean, signals: Array<{ code: string, reason: string }>, error: null }}
 */
export function evaluateEffectiveContractRisk(options) {
  const { data, authorizedPaths, repositoryRoot = null, sensitivePaths = null, maxNormalAuthorizedFiles = 10 } = options;
  const declaredRisk = data?.risk === 'high' ? 'high' : 'normal';
  const projectConfig = repositoryRoot ? loadProjectConfig(repositoryRoot) : null;
  const effectiveSensitivePaths = resolveEffectiveSensitivePaths(sensitivePaths, projectConfig);
  const paths = resolveRiskPaths({ data, authorizedPaths, repositoryRoot, projectConfig });
  const signals = collectInferredRiskSignals({
    data, paths, effectiveSensitivePaths, maxNormalAuthorizedFiles,
  });
  return buildEffectiveRiskResult(declaredRisk, signals);
}

/**
 * @param {{
 *   stampPath: string,
 *   contractData: any,
 *   sourceRoots: Iterable<string>,
 *   authorizedPaths: Iterable<string>,
 *   baseCommitSha?: string | null,
 *   repositoryRoot?: string | null | undefined,
 *   risk?: 'normal' | 'high' | null,
 * }} options
 */
export async function writeContractVerificationStamp({
  stampPath,
  contractData,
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
      data: contractData,
      authorizedPaths: normalizedPaths,
      repositoryRoot: repositoryRoot ?? null,
    }).risk;
  const semanticDigest = computeContractSemanticDigest(contractData);
  const payload = `${JSON.stringify({
    schema: CONTRACT_STAMP_SCHEMA,
    contractSemanticDigest: semanticDigest,
    sourceRoots: [...sourceRoots],
    authorizedPaths: normalizedPaths,
    scenarioIds: scenarioIdsFromData(contractData),
    scenarioTitles: (contractData?.scenarios ?? []).map((sc) => String(sc?.title ?? '')),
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
  if (!isOptionalStringArray(parsed.scenarioTitles)) return false;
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

// Leitura única do carimbo: validade e status saem do mesmo snapshot
// (sem reler entre checagens, onde o arquivo poderia trocar no meio).
function readStampOnce(stampPath, repositoryRoot) {
  return readSafeJson(stampPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
}

function parseContractStampValue(value) {
  return isValidContractStamp(value) ? value : null;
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

const reviewStampVerdicts = new Set(['PASS', 'SKIP', 'FAIL']);

/** Erro do gate de reviewer independente; só risco alto exige identidade configurada + digest. */
export function independentReviewError({ repositoryRoot, risk, verdict, reviewerId = null, reviewDigest = null }) {
  if (risk !== 'high') return null;
  if (verdict === 'SKIP') return `Contrato de risco alto não aceita SKIP: registre a auditoria S4.1 com ${aegisCommand} record-review PASS.`;
  const configured = loadProjectConfig(repositoryRoot).independentReviewerId;
  if (!configured) return 'Contrato de risco alto exige reviewer independente: configure independentReviewerId em .harness/config/project.json.';
  if (reviewerId !== configured) return `Contrato de risco alto exige o reviewer configurado (${configured}): registre com --reviewer ${configured}.`;
  if (!sha256HexPattern.test(reviewDigest ?? '')) return 'Contrato de risco alto exige --review-digest <sha256 da revisão> (só o digest, sem saída bruta).';
  return null;
}

/**
 * @param {{
 *   stampPath: string,
 *   contractData: any,
 *   verdict: string,
 *   reviewerId?: string | null,
 *   reviewDigest?: string | null,
 *   repositoryRoot?: string | null | undefined,
 * }} options
 */
export async function writeReviewStamp({
  stampPath,
  contractData,
  verdict,
  reviewerId = null,
  reviewDigest = null,
  repositoryRoot = undefined,
}) {
  if (!reviewStampVerdicts.has(verdict)) throw new Error('invalid_review_verdict');
  if (reviewDigest !== null && !sha256HexPattern.test(reviewDigest)) throw new Error('invalid_review_digest');
  const semanticDigest = computeContractSemanticDigest(contractData);
  const payload = `${JSON.stringify({
    schema: REVIEW_STAMP_SCHEMA,
    verdict,
    contractSemanticDigest: semanticDigest,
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
      && !(typeof parsed.reviewDigest === 'string' && sha256HexPattern.test(parsed.reviewDigest)))) {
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

function buildInvalidOrMissingReviewFailure(risk, rawStatus) {
  const required = risk === 'high';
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

function validatePresentReviewStamp({ stamp, repositoryRoot, risk, contractData }) {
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
  if (stamp.verdict === 'FAIL') {
    return { ok: false, required, status: /** @type {'INVALID'} */ ('INVALID'), code: 'REVIEW_FAILED', reason: 'Revisão S4.1 registrou FAIL: corrija o contrato e reaudite; FAIL nunca atesta PASS.', stamp };
  }
  if (resolveValidStampDigest(stamp) !== computeContractSemanticDigest(contractData)) {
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
 * }} options
 */
export function validateReviewStamp({ repositoryRoot, contractPath, stampPath = null }) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return {
      ok: false,
      required: false,
      status: /** @type {'UNVERIFIED'} */ ('UNVERIFIED'),
      code: 'CONTRACT_MISSING',
      reason: `Sem contrato ativo; escreva .harness/runtime/decision.json, rode ${aegisCommand} apply e valide o contrato: ${buildContractSealFlow()}.`,
      stamp: null,
    };
  }
  if (contractRead.status !== 'OK') {
    return {
      ok: false,
      required: true,
      status: /** @type {'INVALID'} */ ('INVALID'),
      code: contractRead.status === 'MD_ONLY' ? 'CONTRACT_MD_ONLY' : 'CONTRACT_INVALID',
      reason: contractReadFailureReason(contractRead),
      stamp: null,
    };
  }

  const effectiveRisk = evaluateEffectiveContractRisk({ data: contractRead.data, repositoryRoot }).risk;
  const resolvedStampPath = stampPath ?? resolve(dirname(contractPath), 'contract-review.json');
  const rawRead = readStampOnce(resolvedStampPath, repositoryRoot);
  if (rawRead.status === 'MISSING' && effectiveRisk === 'normal') {
    return { ok: true, required: false, status: /** @type {'NOT_REQUIRED'} */ ('NOT_REQUIRED'), reason: null, stamp: null };
  }

  const stamp = rawRead.status === 'OK' ? parseReviewStampValue(rawRead.value) : null;
  if (!stamp) return buildInvalidOrMissingReviewFailure(effectiveRisk, rawRead.status);
  return validatePresentReviewStamp({ stamp, repositoryRoot, risk: effectiveRisk, contractData: contractRead.data });
}

/** @returns {{ ok: boolean, code?: string, baseCommitSha: string | null, reason: string | null }} */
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
    execFileSyncResolved('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], {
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

function resolveValidatedStampRisk(stamp, contractData, repositoryRoot) {
  const effectiveRisk = evaluateEffectiveContractRisk({
    data: contractData,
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
    rawStatus: read.status,
  };
}

/** @param {string | null} [rawStatus] */
function buildMissingContractStampFailure(rawStatus = null) {
  return {
    ok: false,
    code: rawStatus === 'MISSING' ? 'CONTRACT_STAMP_MISSING' : 'CONTRACT_STAMP_INVALID',
    reason: `contrato ainda não foi validado (selo ausente ou inválido); rode ${aegisCommand} verify-contract antes de editar ou checar arquivos de produto.`,
    stamp: null,
    contractText: null,
    contractData: null,
    contractSemanticDigest: null,
    baseCommitSha: null,
    risk: /** @type {string} */ ('normal'),
  };
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   stampPath?: string | null,
 *   sourceRoots?: string[] | null,
 *   timeoutMs?: number,
 * }} options
 */
export function validateContractStamp({ repositoryRoot, contractPath, stampPath = null, sourceRoots = null, timeoutMs = defaultGitTimeoutMs }) {
  /** @param {string} reason @param {string | null} [code] */
  const fail = (reason, code = null) => ({
    ok: false,
    reason,
    code,
    stamp: null,
    contractText: null,
    contractData: null,
    contractSemanticDigest: null,
    baseCommitSha: null,
    risk: /** @type {string} */ ('normal'),
  });
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  const readFailure = contractReadFailure(contractRead, fail);
  if (readFailure) return readFailure;

  const resolvedStampPath = stampPath ?? resolve(dirname(contractPath), 'contract-verified.json');
  const { stamp, rawStatus } = readContractStampSnapshot(resolvedStampPath, repositoryRoot);
  if (!stamp) return buildMissingContractStampFailure(rawStatus);

  const semanticDigest = computeContractSemanticDigest(contractRead.data);
  if (resolveValidStampDigest(stamp) !== semanticDigest) {
    return fail(`contract.json foi alterado após validação; rode ${aegisCommand} verify-contract novamente.`, 'CONTRACT_STAMP_STALE_DIGEST');
  }
  const contextError = stampContextError(stamp, repositoryRoot, sourceRoots);
  if (contextError) return fail(contextError.reason, contextError.code);

  const ancestry = validateBaseCommitAncestry(repositoryRoot, stamp.baseCommitSha, timeoutMs);
  if (!ancestry.ok) return fail(ancestry.reason ?? 'baseCommitSha inválido', ancestry.code);

  return {
    ok: true,
    reason: null,
    code: null,
    stamp,
    contractText: contractRead.text,
    contractData: contractRead.data,
    contractSemanticDigest: semanticDigest,
    baseCommitSha: ancestry.baseCommitSha,
    risk: resolveValidatedStampRisk(stamp, contractRead.data, repositoryRoot),
  };
}

/**
 * @param {{ repositoryRoot: string, contractPath: string, stampPath?: string | null | undefined, baseCommitSha?: string | null | undefined }} options
 * @returns {string[]}
 */
export function validateContractContinuity({ repositoryRoot, contractPath, stampPath = null, baseCommitSha = null }) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  const stamp = readContractVerificationStamp(
    stampPath ?? resolve(dirname(contractPath), 'contract-verified.json'),
    { repositoryRoot },
  );
  if (contractRead.status !== 'OK' || !Array.isArray(stamp?.scenarioIds)) return [];
  if (stamp.baseCommitSha && baseCommitSha && stamp.baseCommitSha !== baseCommitSha) return [];
  const currentIds = new Set(scenarioIdsFromData(contractRead.data));
  const retiredIds = new Set(contractTextFields(contractRead.data)
    .flatMap(({ text }) => [...text.matchAll(new RegExp(acRetirementDirectivePattern.source, 'giu'))])
    .map((m) => (m[1] ?? '').toUpperCase()));
  const removed = removedSealedScenarios(stamp, contractRead.data, currentIds, retiredIds);
  return removed.length === 0 ? [] : [
    `Continuidade do contrato: ${removed.join(', ')} removido(s) do contrato selado sem aposentadoria explícita; restaure o cenário ou declare em decisions: "Aposenta ${removed[0]}: <motivo>".`,
  ];
}

/** IDs são derivados por posição na forma única: remoção real é título selado ausente. */
function removedSealedScenarios(stamp, data, currentIds, retiredIds) {
  if (!Array.isArray(stamp.scenarioTitles) || stamp.scenarioTitles.length === 0) {
    return stamp.scenarioIds.filter((id) => !currentIds.has(id) && !retiredIds.has(id));
  }
  const currentTitles = new Set((data?.scenarios ?? []).map((sc) => String(sc?.title ?? '')));
  return stamp.scenarioTitles
    .map((title, index) => ({ title, id: stamp.scenarioIds[index] ?? `AC-${index + 1}` }))
    .filter(({ title, id }) => title && !currentTitles.has(title) && !retiredIds.has(id))
    .map(({ id }) => id);
}

function assertInsideRepo(repositoryRoot, relPath) {
  const checked = resolveSafePathInRoot(relPath, repositoryRoot);
  return checked.ok ? checked.canonicalPath : null;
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

function collectMissingTestErrors(repositoryRoot, authorizedPaths, sourceRoots, protectedPaths) {
  const out = [];
  const execProd = authorizedPaths.filter((p) => executableCodeExtensionPattern.test(p) && !isProductTestPath(p));
  if (execProd.length === 0 || authorizedPaths.some(isProductTestPath)) return out;
  const existingTests = listProductTestPaths(repositoryRoot, sourceRoots, protectedPaths);
  if (existingTests.length === 0) return out; // repo sem testes: template sugere :novo, sem travar contrato legado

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
    out.push('Nenhum arquivo de teste listado em authorizedFiles; testes em diretório separado não têm cobertura automática — inclua o arquivo de teste alvo junto do código para o contrato ser fechável.');
  }
  return out;
}

/** @param {{ code: string, message: string, contractPath: string, jsonPath?: string | null, diagnostics?: any[] | null }} options */
function makeEarlyContractFailure({ code, message, contractPath, jsonPath = null, diagnostics = null }) {
  const diags = diagnostics ?? [buildContractDiagnostic(code, { message, evidence: { file: contractPath } })];
  return {
    ok: false,
    failureCode: code,
    errors: diags.map((d) => d.message),
    diagnostics: diags,
    warnings: [],
    authorizedPaths: [],
    authorizedPathLineCounts: {},
    scenarioCount: 0,
    risk: null,
    declaredRisk: null,
    inferredRisk: null,
    riskSignals: [],
    contractText: '',
    contractData: null,
    contractSemanticDigest: null,
    sourceRoots: [],
    workspaceFreshness: 'NO_CONTRACT',
    contractJsonPath: jsonPath,
  };
}

/** @param {any} source @param {string} contractPath @returns {{ ok: true, data: any, markdown: string, jsonPath: string | null, schemaDiagnostics?: any[] } | { ok: false, earlyResult: ReturnType<typeof makeEarlyContractFailure> }} */
function invalidContractInputResult(source, contractPath) {
  if (source.data) {
    // Schema inválido mas estrutura utilizável: acumula diagnósticos
    // semânticos (pendentes, fronteira, refs) junto aos de schema.
    return { ok: true, data: source.data, markdown: '', jsonPath: source.jsonPath, schemaDiagnostics: source.diagnostics ?? [] };
  }
  const diagnostics = Array.isArray(source.diagnostics) ? source.diagnostics : [];
  return {
    ok: false,
    earlyResult: makeEarlyContractFailure({
      code: diagnostics[0]?.code ?? 'CONTRACT_INVALID',
      message: '',
      contractPath,
      jsonPath: source.jsonPath,
      diagnostics,
    }),
  };
}

/** @param {string} contractPath @param {string} repositoryRoot @returns {{ ok: true, data: any, markdown: string, jsonPath: string | null, schemaDiagnostics?: any[] } | { ok: false, earlyResult: ReturnType<typeof makeEarlyContractFailure> }} */
function readContractInputForVerification(contractPath, repositoryRoot) {
  const source = readContractJsonSource(contractPath, { repositoryRoot });
  if (source.status === 'OK') return { ok: true, data: source.data, markdown: source.markdown ?? '', jsonPath: source.jsonPath };
  if (source.status === 'MISSING') {
    return {
      ok: false,
      earlyResult: makeEarlyContractFailure({
        code: 'CONTRACT_MISSING',
        message: `Contrato não encontrado em ${source.jsonPath ?? contractPath}`,
        contractPath,
        jsonPath: source.jsonPath,
      }),
    };
  }
  if (source.status === 'MD_ONLY') {
    return {
      ok: false,
      earlyResult: makeEarlyContractFailure({
        code: 'CONTRACT_MD_ONLY',
        message: `contract.md sem contract.json não é contrato (render somente leitura); escreva .harness/runtime/decision.json e rode ${aegisCommand} apply.`,
        contractPath,
        jsonPath: source.jsonPath,
      }),
    };
  }
  if (source.status === 'UNSUPPORTED') {
    return {
      ok: false,
      earlyResult: makeEarlyContractFailure({
        code: 'CONTRACT_INVALID',
        message: 'Contrato deve ser JSON (.json); Markdown é só o render somente leitura de contract.json.',
        contractPath,
        jsonPath: null,
      }),
    };
  }
  if (source.status === 'INVALID') return invalidContractInputResult(source, contractPath);
  return {
    ok: false,
    earlyResult: makeEarlyContractFailure({
      code: 'CONTRACT_UNSAFE',
      message: 'Contrato não pode ser symlink ou não-arquivo.',
      contractPath,
      jsonPath: source.jsonPath,
    }),
  };
}

function validatePendingMarkers(fields, diagnostics) {
  for (const { field, text } of fields) {
    if (!hasPendingMarker(text)) continue;
    const token = text.trim().slice(0, 80);
    diagnostics.push(buildContractDiagnostic('CONTRACT_PENDING_MARKER', {
      message: `Marcador pendente em ${field}: "${token}" (campo: ${field})`,
      evidence: { field, source: 'contract.json', token },
    }));
  }
}

function validateAuthorizedFileBoundary({ file, index, repositoryRoot, effectiveRoots, protectedPaths, diagnostics }) {
  const field = `/authorizedFiles/${index}`;
  const candidate = String(file?.path ?? '');
  const evidence = { field, source: 'contract.json', token: candidate };
  if (forbiddenPathPattern.test(candidate)) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
      message: `Violação de fronteira em authorizedFiles: "${candidate}" (campo: ${field})`,
      evidence,
    }));
    return;
  }
  const token = normalizeContractPathToken(candidate);
  if (!token.startsWith('/') && !isValidContractPathToken(token)) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_INVALID', {
      message: `Caminho inválido em authorizedFiles (charset não suportado, sem truncar): "${candidate}" (campo: ${field})`,
      evidence,
    }));
    return;
  }
  if (token.endsWith('/')) {
    const normalizedDir = normalizeRepoRelativePath(repositoryRoot, token.slice(0, -1));
    if (!normalizedDir || !isEditableProductPath(normalizedDir, effectiveRoots, protectedPaths)) {
      diagnostics.push(buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
        message: `Arquivo fora da fronteira de produto (${sourceRootsLabel(effectiveRoots)}) em authorizedFiles: "${candidate}" (campo: ${field})`,
        evidence,
      }));
    } else {
      diagnostics.push(buildContractDiagnostic('CONTRACT_GENERIC_DIRECTORY', {
        message: `Diretório genérico não permitido em authorizedFiles (liste arquivos específicos em ${sourceRootsLabel(effectiveRoots)}): "${candidate}" (campo: ${field})`,
        evidence,
      }));
    }
    return;
  }
  const normalized = normalizeRepoRelativePath(repositoryRoot, token);
  if (!normalized || !isEditableProductPath(normalized, effectiveRoots, protectedPaths) || effectiveRoots.includes(normalized)) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
      message: `Arquivo fora da fronteira de produto (${sourceRootsLabel(effectiveRoots)}) em authorizedFiles: "${candidate}" (campo: ${field})`,
      evidence,
    }));
  }
}

function validateSymbolInWholeFile({ repositoryRoot, refPath, absPath, text, field, match, fileTextCache, symbolCache }) {
  const symMatch = text.slice(0, match.index).match(symbolBeforeRefPattern);
  if (!symMatch) return null;
  const symbolName = symMatch[1];
  if (!fileTextCache.has(refPath)) {
    const readRes = readSafeUtf8Text(absPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
    if (readRes.status !== 'OK' || readRes.text === null) {
      return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
        message: `Referência aponta para symlink ou não-arquivo em ${field}: ${refPath} (campo: ${field})`,
        evidence: { file: refPath, field, source: 'contract.json', token: refPath },
      });
    }
    fileTextCache.set(refPath, readRes.text);
  }
  const fileText = fileTextCache.get(refPath);
  const symRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(symbolName)}(?![A-Za-z0-9_$])`, 'u');
  if (symRe.test(fileText)) return null;

  if (!symbolCache.has(refPath)) {
    symbolCache.set(refPath, extractFileSymbols(refPath, fileText, { astLanguages: loadProjectConfig(repositoryRoot).astLanguages }));
  }
  if (symbolCache.get(refPath).some((s) => s.name === symbolName)) return null;
  return buildContractDiagnostic('CONTRACT_SYMBOL_NOT_FOUND', {
    message: `Símbolo '${symbolName}' não encontrado em ${refPath} (${field}) (campo: ${field})`,
    evidence: { file: refPath, field, source: 'contract.json', symbol: symbolName, token: symbolName },
  });
}

function validateDirectoryRef(refPath, ctx) {
  const absDir = assertInsideRepo(ctx.repositoryRoot, refPath);
  if (!absDir) {
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message: `Caminho inválido fora do repositório em ${ctx.field}: ${refPath} (campo: ${ctx.field})`,
      evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
    });
  }
  if (!existsSync(absDir) && !ctx.matchIsNew) {
    return buildContractDiagnostic('CONTRACT_MISSING_FILE_REF', {
      message: `Diretório inexistente citado em ${ctx.field}: ${refPath} (campo: ${ctx.field})`,
      evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
    });
  }
  return null;
}

function validateExistingFileRef(refPath, absPath, match, ctx) {
  const stats = lstatSync(absPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message: `Referência aponta para symlink ou não-arquivo em ${ctx.field}: ${refPath} (campo: ${ctx.field})`,
      evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
    });
  }
  return validateSymbolInWholeFile({
    repositoryRoot: ctx.repositoryRoot,
    refPath,
    absPath,
    text: ctx.text,
    field: ctx.field,
    match,
    fileTextCache: ctx.fileTextCache,
    symbolCache: ctx.symbolCache,
  });
}

// Com raiz '.' o scanner casa qualquer a/b, inclusive prosa ("data/nome",
// "30/fev"). Sem crases, sem [novo]/novo autorizado, sem extensão conhecida
// e com primeiro segmento fora das entradas reais da raiz, o token não é
// referência de arquivo: se fosse arquivo existente, o primeiro segmento
// existiria. Crases, extensão conhecida, diretório existente e segmento
// iniciado por '.' (traversal/oculto) seguem estritos; fora da raiz '.'
// o prefixo já é raiz conhecida, então nada é isento. authorizedFiles
// nunca passa por aqui.
function isUnquotedProseSlash(match, refPath, ctx) {
  if (!ctx.wholeRepoRoot || match.quoted || ctx.matchIsNew || !ctx.rootEntries) return false;
  const segments = refPath.split('/').filter(Boolean);
  // Token pontuado sem barra e sem extensão conhecida é identificador de
  // código em prosa ("local.lastModified", "max(local.lastModified"), não
  // arquivo: arquivo sem diretório citado em prosa tem extensão conhecida.
  if (segments.length < 2) {
    const bare = refPath.replace(/^[([]+/u, '').replace(/[)\].]+$/u, '');
    return bare.includes('.') && !knownFileExtensionPattern.test(bare);
  }
  const first = segments[0].replace(/^[([]+/u, '').replace(/[)\].]+$/u, '');
  if (!first || first.startsWith('.') || ctx.rootEntries.has(first.normalize('NFC').toLowerCase())) return false;
  const last = segments[segments.length - 1].replace(/[)\].]+$/u, '');
  return !knownFileExtensionPattern.test(last);
}

function validateSingleFileRef(match, ctx) {
  const refPath = normalizeContractPathToken(match.path);
  if (!refPath || ctx.bareRootSet.has(refPath)) return null;
  ctx.matchIsNew = isNewAdjacent(ctx.text, match.index, match.end, match.taggedNew) || ctx.newPathSet.has(refPath);
  if (isUnquotedProseSlash(match, refPath, ctx)) return null;
  if (match.invalid) {
    return buildContractDiagnostic('CONTRACT_INVALID', {
      message: `Caminho inválido citado em ${ctx.field} (charset não suportado, sem truncar): ${match.path} (campo: ${ctx.field})`,
      evidence: { file: match.path, field: ctx.field, source: 'contract.json', token: match.path },
    });
  }
  return validateResolvedFileRef(refPath, match, ctx);
}

function validateResolvedFileRef(refPath, match, ctx) {
  if (refPath.endsWith('/')) return validateDirectoryRef(refPath, ctx);

  const resolved = resolveSafePathInRoot(refPath, ctx.repositoryRoot);
  if (!resolved.ok || !resolved.canonicalPath) {
    const message = resolved.reason === 'symlink_leaf' || resolved.reason === 'symlink_ancestor'
      ? `Referência aponta para symlink ou não-arquivo em ${ctx.field}: ${refPath} (campo: ${ctx.field})`
      : `Caminho inválido fora do repositório em ${ctx.field}: ${refPath} (campo: ${ctx.field})`;
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message,
      evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
    });
  }
  const absPath = resolved.canonicalPath;
  if (!existsSync(absPath)) {
    if (!ctx.matchIsNew && !ctx.deletedAuthorizedPaths.has(refPath)) {
      return buildContractDiagnostic('CONTRACT_MISSING_FILE_REF', {
        message: `Arquivo inexistente sem marcação [novo] em ${ctx.field}: ${refPath} (campo: ${ctx.field})`,
        evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
      });
    }
    return null;
  }
  return validateExistingFileRef(refPath, absPath, match, ctx);
}

function validateTextFieldFileRefs({ repositoryRoot, fields, effectiveRoots, newPaths, deletedAuthorizedPaths = new Set() }) {
  const diagnostics = [];
  const newPathSet = new Set(newPaths);
  const fileTextCache = new Map();
  const symbolCache = new Map();
  const refRoots = effectiveRoots.includes('.')
    ? ['.']
    : [...new Set([...effectiveRoots, 'src', 'app', 'lib'])];
  const bareRootSet = new Set(refRoots.map((r) => `${r}/`));
  const wholeRepoRoot = refRoots.includes('.');
  // Entradas reais da raiz (arquivo, diretório ou symlink, mesmo quebrado),
  // normalizadas para FS case-insensitive/Unicode; leitura impossível não
  // isenta nada (fail-closed).
  let rootEntries = null;
  if (wholeRepoRoot) {
    try {
      rootEntries = new Set(readdirSync(repositoryRoot).map((name) => name.normalize('NFC').toLowerCase()));
    } catch {
      rootEntries = null;
    }
  }

  for (const { field, text, outOfScope, authorizedFile } of fields) {
    if (outOfScope || authorizedFile) continue;
    for (const line of text.split('\n')) {
      const ctx = {
        repositoryRoot, text: line, field, matchIsNew: false, bareRootSet, newPathSet, deletedAuthorizedPaths, fileTextCache, symbolCache, wholeRepoRoot, rootEntries,
      };
      for (const match of scanContractPathMatches(line, refRoots)) {
        const diag = validateSingleFileRef(match, ctx);
        if (diag) diagnostics.push(diag);
      }
    }
  }
  return diagnostics;
}

function isSkippableAuthorizedFileRef(candidate, token) {
  return !token || token.endsWith('/') || forbiddenPathPattern.test(candidate)
    || (!token.startsWith('/') && !isValidContractPathToken(token));
}

function validateExistingAuthorizedFileRef({ file, field, normalized, canonicalPath, diagnostics, warnings }) {
  const stats = lstatSync(canonicalPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message: `Referência aponta para symlink ou não-arquivo em ${field}: ${normalized} (campo: ${field})`,
      evidence: { file: normalized, field, source: 'contract.json', token: normalized },
    }));
    return;
  }
  if (file?.isNew === true) {
    warnings.push(`Arquivo marcado como novo em authorizedFiles já existe no disco: \`${normalized}\` (remova ":novo" se for edição ou verifique para não sobrescrever).`);
  }
}

const regularGitFileLinePattern = /^(100644|100755) blob [0-9a-f]{40}\t(.+)$/u;

function isRegularFileInGitCommit(repositoryRoot, commitSha, relPath, timeoutMs = defaultGitTimeoutMs) {
  if (typeof commitSha !== 'string' || !gitShaPattern.test(commitSha.trim())) return false;
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.startsWith('-')) return false;
  try {
    const out = execFileSyncResolved(
      'git',
      ['-c', 'core.quotepath=false', 'ls-tree', '-z', commitSha.trim(), '--', relPath],
      { cwd: repositoryRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, env: buildSanitizedGitEnv() },
    );
    const first = out.split('\0')[0] ?? '';
    const match = regularGitFileLinePattern.exec(first);
    return Boolean(match && match[2] === relPath);
  } catch {
    return false;
  }
}

function isDeletedAuthorizedBaseFile(file, repositoryRoot, baseSha) {
  if (file?.isNew === true) return null;
  const candidate = String(file?.path ?? '');
  const token = normalizeContractPathToken(candidate);
  if (isSkippableAuthorizedFileRef(candidate, token)) return null;
  const normalized = normalizeRepoRelativePath(repositoryRoot, token);
  if (!normalized) return null;
  const resolved = resolveSafePathInRoot(normalized, repositoryRoot);
  if (!resolved.ok || !resolved.canonicalPath || existsSync(resolved.canonicalPath)) return null;
  return isRegularFileInGitCommit(repositoryRoot, baseSha, normalized) ? normalized : null;
}

function resolveDeletedAuthorizedPathsFromBase({ repositoryRoot, data, allowDeletedFromBaseSha }) {
  const deleted = new Set();
  if (typeof allowDeletedFromBaseSha !== 'string' || !gitShaPattern.test(allowDeletedFromBaseSha.trim())) return deleted;
  for (const file of authorizedFileEntries(data)) {
    const relPath = isDeletedAuthorizedBaseFile(file, repositoryRoot, allowDeletedFromBaseSha);
    if (relPath) deleted.add(relPath);
  }
  return deleted;
}

function validateAuthorizedFileRef(file, index, { repositoryRoot, diagnostics, warnings, deletedAuthorizedPaths }) {
  const field = `/authorizedFiles/${index}`;
  const candidate = String(file?.path ?? '');
  const token = normalizeContractPathToken(candidate);
  if (isSkippableAuthorizedFileRef(candidate, token)) return;
  const normalized = normalizeRepoRelativePath(repositoryRoot, token);
  if (!normalized) return;
  const resolved = resolveSafePathInRoot(normalized, repositoryRoot);
  if (!resolved.ok || !resolved.canonicalPath) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message: `Referência aponta para symlink ou não-arquivo em ${field}: ${normalized} (campo: ${field})`,
      evidence: { file: normalized, field, source: 'contract.json', token: normalized },
    }));
    return;
  }
  if (!existsSync(resolved.canonicalPath)) {
    if (file?.isNew !== true && !deletedAuthorizedPaths.has(normalized)) {
      diagnostics.push(buildContractDiagnostic('CONTRACT_MISSING_FILE_REF', {
        message: `Arquivo inexistente sem marcação ":novo" em ${field}: ${normalized} — se é a criar, escreva "${normalized}:novo" (campo: ${field})`,
        evidence: { file: normalized, field, source: 'contract.json', token: normalized },
      }));
    }
    return;
  }
  validateExistingAuthorizedFileRef({
    file, field, normalized, canonicalPath: resolved.canonicalPath, diagnostics, warnings,
  });
}

function validateAuthorizedFileRefs({ repositoryRoot, data, deletedAuthorizedPaths = new Set() }) {
  const diagnostics = [];
  const warnings = [];
  authorizedFileEntries(data).forEach((file, index) => {
    validateAuthorizedFileRef(file, index, { repositoryRoot, diagnostics, warnings, deletedAuthorizedPaths });
  });
  return { diagnostics, warnings };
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

function collectArchitectureRuleDiagnostics(repositoryRoot, fields) {
  const archRules = loadArchitectureRulesOrNull(repositoryRoot);
  if (archRules === null) {
    return [buildContractDiagnostic('CONTRACT_ARCHITECTURE_VIOLATION', {
      message: 'ARCHITECTURE.md inválido, symlink ou acima do limite seguro.',
      evidence: { file: 'ARCHITECTURE.md' },
    })];
  }
  const violations = findContractArchitectureViolationDetails(
    archRules,
    fields.map(({ field, text, outOfScope }) => ({ text, location: field, outOfScope })),
  );
  return violations.map((violation) => buildContractDiagnostic('CONTRACT_ARCHITECTURE_VIOLATION', {
    message: violation.message,
    evidence: {
      file: 'ARCHITECTURE.md',
      field: violation.location,
      source: 'contract.json',
      token: violation.token,
    },
  }));
}

/**
 * Verificação mecânica do contrato JSON (0 tokens), só a partir dos dados:
 * - schema estrito + cenários AC-* (parseContractJson);
 * - zero marcadores pendentes nos campos de texto;
 * - fronteira unificada com guard-path e check sobre `authorizedFiles`;
 * - existência física de arquivos autorizados/citados e símbolos
 *   (salvo skipFileLineChecks); risco efetivo e regras [hard].
 * O render Markdown é devolvido como evidência, nunca parseado.
 */
/** @param {{ repositoryRoot: string, data: any, fields: any, effectiveRoots: string[], protectedPaths: string[], authorizedPaths: string[], newPaths: string[], allowDeletedFromBaseSha: string | null, diagnostics: any[], warnings: string[] }} options */
function appendAuthorizedFileDiagnostics({
  repositoryRoot, data, fields, effectiveRoots, protectedPaths, authorizedPaths, newPaths,
  allowDeletedFromBaseSha, diagnostics, warnings,
}) {
  const deletedAuthorizedPaths = resolveDeletedAuthorizedPathsFromBase({
    repositoryRoot,
    data,
    allowDeletedFromBaseSha,
  });
  const authorizedRefs = validateAuthorizedFileRefs({ repositoryRoot, data, deletedAuthorizedPaths });
  diagnostics.push(...authorizedRefs.diagnostics);
  warnings.push(...authorizedRefs.warnings);
  diagnostics.push(...validateTextFieldFileRefs({ repositoryRoot, fields, effectiveRoots, newPaths, deletedAuthorizedPaths }));
  for (const message of collectMissingTestErrors(repositoryRoot, authorizedPaths, effectiveRoots, protectedPaths)) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_MISSING_TEST_FILE', { message, evidence: { field: '/authorizedFiles', source: 'contract.json' } }));
  }
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   expectedSnapshotDigest?: string | null,
 *   sourceRoots?: string[] | null,
 *   skipFileLineChecks?: boolean,
 *   allowDeletedFromBaseSha?: string | null,
 * }} options
 */
export function verifyContract({
  repositoryRoot,
  contractPath,
  expectedSnapshotDigest = null,
  sourceRoots = null,
  skipFileLineChecks = false,
  allowDeletedFromBaseSha = null,
}) {
  const input = readContractInputForVerification(contractPath, repositoryRoot);
  if (!input.ok) return input.earlyResult;

  const { data, markdown, jsonPath } = input;
  const diagnostics = [...(input.schemaDiagnostics ?? [])];
  const warnings = [];
  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const projectConfig = loadProjectConfig(repositoryRoot);
  const protectedPaths = projectConfig.protectedPaths;
  const fields = contractTextFields(data);

  validatePendingMarkers(fields, diagnostics);
  data.authorizedFiles.forEach((file, index) => {
    validateAuthorizedFileBoundary({ file, index, repositoryRoot, effectiveRoots, protectedPaths, diagnostics });
  });

  const { authorizedPaths, newPaths } = authorizedPathsFromData(data, effectiveRoots, repositoryRoot, protectedPaths);
  if (authorizedPaths.length === 0) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_EMPTY_FILES', {
      message: `authorizedFiles não declara nenhum caminho autorizado dentro da fronteira (${sourceRootsLabel(effectiveRoots)}). (campo: /authorizedFiles)`,
      evidence: { field: '/authorizedFiles', source: 'contract.json' },
    }));
  }

  if (!skipFileLineChecks) {
    appendAuthorizedFileDiagnostics({
      repositoryRoot, data, fields, effectiveRoots, protectedPaths, authorizedPaths, newPaths,
      allowDeletedFromBaseSha, diagnostics, warnings,
    });
  }

  const riskEval = evaluateEffectiveContractRisk({
    data,
    authorizedPaths,
    repositoryRoot,
    sensitivePaths: projectConfig.sensitivePaths,
  });
  if (riskEval.elevated) {
    const signalCodes = riskEval.signals.map((signal) => signal.code).join(', ');
    warnings.push(`Risco efetivo elevado automaticamente de normal para high por sinais determinísticos (${signalCodes}); revisão independente S4.1 obrigatória.`);
  }
  diagnostics.push(...collectArchitectureRuleDiagnostics(repositoryRoot, fields));

  const freshness = inspectWorkspaceFreshness(repositoryRoot, expectedSnapshotDigest);
  appendFreshnessWarning(warnings, freshness);

  return {
    ok: diagnostics.length === 0,
    failureCode: diagnostics[0]?.code ?? null,
    errors: diagnostics.map((d) => d.message),
    diagnostics,
    warnings,
    authorizedPaths,
    authorizedPathLineCounts: collectAuthorizedPathLineCounts(repositoryRoot, authorizedPaths),
    scenarioCount: data.scenarios.length,
    risk: riskEval.risk,
    declaredRisk: riskEval.declaredRisk,
    inferredRisk: riskEval.inferredRisk,
    riskSignals: riskEval.signals,
    contractText: markdown,
    contractData: data,
    contractSemanticDigest: computeContractSemanticDigest(data),
    sourceRoots: effectiveRoots,
    workspaceFreshness: freshness.workspaceFreshness,
    contractJsonPath: jsonPath,
  };
}

const architectureErrorPattern = /^(?:Violação de [A-Z0-9_-]+ em |ARCHITECTURE\.md inválido)/u;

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
