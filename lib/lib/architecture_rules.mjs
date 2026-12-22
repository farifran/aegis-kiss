import { posix, resolve } from 'node:path';
import { canonicalDigest, compareCodeUnits, escapeRegex } from './canonical_json.mjs';
import { defaultMaxSafeReadBytes, readSafeUtf8Text } from './safe_fs.mjs';

const bulletRulePattern = /^\s*[-*]\s+(?:`|\*\*)?([A-Z][A-Z0-9_-]+)(?:`|\*\*)?\s*[([]\s*(hard|default)\s*[)\]]\s*((?:\[\s*forbid(?:-import)?\s*:\s*[^\]]+\]\s*)*):\s*(.+)$/iu;
const ruleBracketTagPattern = /\[\s*(forbid-import|forbid)\s*:\s*([^\]]+)\]/giu;
const outOfScopePrefixPattern = /^\s*(?:[-*]|\d+\.)?\s*(?:\*\*|`)?(?:fora do escopo|out of scope|podad[oa]\s+por\s+kiss)\b/iu;
const governedVerbSuffix = '(?:\\s+(?:de\\s+)?(?:usar|utilizar|acoplar|chamar|invocar|introduzir|aplicar|atribuir|use|call))?';
const negationBeforeTokenPattern = new RegExp(
  `\\b(?:proibid[oa]s?${governedVerbSuffix}|proibi[cç][aã]o${governedVerbSuffix}|vedad[oa]s?${governedVerbSuffix}|n[aã]o\\s+(?:usar|utilizar|acoplar|chamar|invocar|introduzir|aplicar|atribuir)|nunca${governedVerbSuffix}|sem${governedVerbSuffix}|rejeitar|rejeitad[oa]s?|remov(?:er|endo|id[oa]s?)|elimin(?:ar|ando|ad[oa]s?)|evitar${governedVerbSuffix}|evitando${governedVerbSuffix}|substitu(?:ir|indo|id[oa]s?)|fora do escopo|out of scope|podad[oa]\\s+por\\s+kiss)\\b`,
  'iu',
);
const affirmativeVerbPattern = /\b(?:usar|utilizar|chamar|invocar|aplicar|introduzir|atribuir|use|call)\b/iu;

function buildForbiddenTokenRegex(rawToken) {
  const token = rawToken.trim();
  if (!token) return null;
  if (token.endsWith('()')) {
    const base = token.slice(0, -2).trim().split(/\s+/u).map(escapeRegex).join('\\s+');
    return new RegExp(`(?<![A-Za-z0-9_$])${base}\\s*\\(\\s*\\)`, 'gu');
  }
  const escaped = token.split(/\s+/u).map(escapeRegex).join('\\s+');
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'gu');
}

export function updateFenceState(line, activeFence) {
  const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/u);
  if (!fenceMatch || !fenceMatch[1]) {
    return { matched: false, activeFence };
  }
  const fenceSeq = fenceMatch[1];
  const marker = fenceSeq[0];
  if (!activeFence) {
    return { matched: true, activeFence: { marker, length: fenceSeq.length } };
  }
  if (marker === activeFence.marker && fenceSeq.length >= activeFence.length) {
    return { matched: true, activeFence: null };
  }
  return { matched: true, activeFence };
}

function parseForbidImportPair(rawItem) {
  const cleaned = rawItem.trim().replace(/^`|`$/gu, '');
  const arrowIdx = cleaned.indexOf('->');
  if (arrowIdx <= 0) return null;
  const from = cleaned.slice(0, arrowIdx).trim().replace(/^`|`$/gu, '').replaceAll('\\', '/');
  const to = cleaned.slice(arrowIdx + 2).trim().replace(/^`|`$/gu, '').replaceAll('\\', '/');
  if (!from || !to) return null;
  return { from, to };
}

function parseRuleBracketTags(rawTags) {
  const forbidSet = new Set();
  const forbidImportMap = new Map();
  for (const tagMatch of String(rawTags ?? '').matchAll(ruleBracketTagPattern)) {
    const kind = (tagMatch[1] ?? '').toLowerCase();
    const items = (tagMatch[2] ?? '').split(',');
    if (kind === 'forbid') {
      for (const item of items) {
        const token = item.trim().replace(/^`|`$/gu, '');
        if (token) forbidSet.add(token);
      }
    } else if (kind === 'forbid-import') {
      for (const item of items) {
        const pair = parseForbidImportPair(item);
        if (pair) forbidImportMap.set(`${pair.from}->${pair.to}`, pair);
      }
    }
  }
  return { forbid: [...forbidSet], forbidImports: [...forbidImportMap.values()] };
}

function parseArchitectureRuleLine(line) {
  const match = line.match(bulletRulePattern);
  if (!match || !match[1] || !match[2] || !match[4]) return null;
  const { forbid, forbidImports } = parseRuleBracketTags(match[3]);
  const rule = {
    id: match[1].toUpperCase(),
    level: match[2].toLowerCase(),
    forbid,
    statement: match[4].trim(),
  };
  if (forbidImports.length > 0) rule.forbidImports = forbidImports;
  return rule;
}

/**
 * Lê regras compactas (`- `ID` [hard|default] [forbid: tok1, tok2]: texto`) diretamente de ARCHITECTURE.md.
 * Fonte única humana, sem espelho JSON nem heurística de palavras-chave.
 * @param {string | null | undefined} repositoryRoot
 * @param {{ maxBytes?: number | undefined }} [options]
 */
export function loadArchitectureRules(repositoryRoot, { maxBytes = defaultMaxSafeReadBytes } = {}) {
  if (!repositoryRoot) return [];
  const archPath = resolve(repositoryRoot, 'ARCHITECTURE.md');
  const readRes = readSafeUtf8Text(archPath, { repositoryRoot, maxBytes });
  if (readRes.status === 'MISSING') return [];
  if (readRes.status !== 'OK' || readRes.text === null) {
    throw new Error('unsafe_architecture_file');
  }

  const rules = [];
  const withoutComments = readRes.text
    .replace(/\r\n?/gu, '\n')
    .replace(/<!--[\s\S]*?-->/gu, '');
  let activeFence = null;
  for (const line of withoutComments.split('\n')) {
    const fenceState = updateFenceState(line, activeFence);
    activeFence = fenceState.activeFence;
    if (fenceState.matched || activeFence) continue;
    const parsed = parseArchitectureRuleLine(line);
    if (parsed) rules.push(parsed);
  }
  return rules;
}

export function loadArchitectureRulesOrNull(repositoryRoot) {
  try {
    return loadArchitectureRules(repositoryRoot);
  } catch (error) {
    if (error instanceof Error && error.message === 'unsafe_architecture_file') return null;
    throw error;
  }
}


function resolveRuleForbiddenTokens(rule) {
  if (Array.isArray(rule.forbid) && rule.forbid.length > 0) {
    return rule.forbid;
  }
  if (rule.id.includes('DETERMINISTIC-TIME') || /date\.now/iu.test(rule.statement)) {
    return ['Date.now()', 'new Date()'];
  }
  return [];
}

function buildRuleChecks(rules) {
  const checks = [];
  for (const rule of rules) {
    if (rule.level !== 'hard') continue;
    for (const token of resolveRuleForbiddenTokens(rule)) {
      const regex = buildForbiddenTokenRegex(token);
      if (regex) checks.push({ ruleId: rule.id, token, regex });
    }
  }
  return checks;
}

function isNegatedTokenMatch(line, matchIndex) {
  // Isola a cláusula anterior sem quebrar identificadores (Date.now()) nem caminhos (src/clock.ts)
  const before = line.slice(0, matchIndex);
  const lastClause = before.split(/;|\.(?:\s+|$)/u).at(-1) ?? '';
  const negMatch = lastClause.match(negationBeforeTokenPattern);
  if (!negMatch || negMatch.index === undefined) return false;
  const between = lastClause.slice(negMatch.index + negMatch[0].length);
  return !affirmativeVerbPattern.test(between);
}

function findFirstCheckViolation(text, location, { ruleId, token, regex }) {
  for (const match of text.matchAll(regex)) {
    if (match.index === undefined) continue;
    if (isNegatedTokenMatch(text, match.index)) continue;
    return {
      ruleId,
      token,
      location,
      message: `Violação de ${ruleId} em ${location}: termo proibido '${token}' citado fora de contexto de negação/exclusão.`,
    };
  }
  return null;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value ? value : null;
}

function resolveEntryLocation(entry) {
  return nonEmptyString(entry?.location) ?? nonEmptyString(entry?.field) ?? 'contrato';
}

function isOutOfScopeEntry(entry, location) {
  // Menção benigna fora do escopo: flag explícita do campo JSON ou o
  // próprio pointer `/outOfScope/...`. Ponteiros conflitantes
  // (location ≠ field) não isentam — fail-closed.
  const field = nonEmptyString(entry?.field);
  if (field !== null && location !== 'contrato' && field !== location) return false;
  if (entry?.outOfScope === true) return true;
  const pointer = field ?? location;
  return pointer === '/outOfScope' || pointer.startsWith('/outOfScope/');
}

function scannableEntry(entry) {
  const text = typeof entry?.text === 'string' ? entry.text : '';
  if (!text || outOfScopePrefixPattern.test(text)) return null;
  const location = resolveEntryLocation(entry);
  return isOutOfScopeEntry(entry, location) ? null : { text, location };
}

/**
 * Verifica violações mecânicas de regras `hard` de ARCHITECTURE.md nos
 * campos de texto do contrato JSON (`{ text, location }`, location é o
 * JSON pointer do campo):
 * - tokens declarados em `[forbid: ...]` em qualquer regra `hard` (ex.: innerHTML, eval, Date.now());
 * - fallback para `DETERMINISTIC-TIME` (`Date.now()` / `new Date()`).
 * Ignora menções precedidas por negação/exclusão explícita na mesma cláusula
 * e campos fora do escopo (`outOfScope: true` ou pointer `/outOfScope/...`),
 * onde citar o token é declarar exclusão, não uso. Todo o resto — scope,
 * decisions, scenarios, authorizedFiles — continua fail-closed.
 * @param {any[]} rules
 * @param {Array<{ text: string, location?: string, field?: string, outOfScope?: boolean }>} entries
 * @returns {Array<{ ruleId: string, token: string, location: string, message: string }>}
 */
export function findContractArchitectureViolationDetails(rules, entries) {
  const violations = [];
  if (!Array.isArray(rules) || rules.length === 0) return violations;

  const checks = buildRuleChecks(rules);
  if (checks.length === 0) return violations;

  for (const entry of Array.isArray(entries) ? entries : []) {
    const scannable = scannableEntry(entry);
    if (!scannable) continue;
    for (const check of checks) {
      const violation = findFirstCheckViolation(scannable.text, scannable.location, check);
      if (violation) violations.push(violation);
    }
  }

  return violations;
}

/**
 * Mesma verificação, só as mensagens (API histórica dos chamadores de teste).
 * @param {any[]} rules
 * @param {Array<{ text: string, location?: string, field?: string, outOfScope?: boolean }>} entries
 * @returns {string[]}
 */
export function findContractArchitectureViolations(rules, entries) {
  return findContractArchitectureViolationDetails(rules, entries).map((violation) => violation.message);
}

/** Digest das regras parseadas (não do texto bruto): comentário/formatação não invalidam o selo. */
export function computeArchitectureDigest(repositoryRoot) {
  return canonicalDigest(loadArchitectureRules(repositoryRoot));
}

export function safeComputeArchitectureDigest(repositoryRoot) {
  try {
    return computeArchitectureDigest(repositoryRoot);
  } catch {
    return null;
  }
}

function matchesImportBoundaryPrefix(candidate, boundary) {
  const normalized = candidate.replace(/^\.\//u, '');
  const target = boundary.replace(/^\.\//u, '');
  if (!normalized || !target) return false;
  if (target.endsWith('/')) return normalized.startsWith(target);
  return normalized === target || normalized.startsWith(`${target}/`);
}

function resolveAliasTargets(spec, pathAliases) {
  const targets = [];
  for (const alias of pathAliases) {
    if (alias.hasWildcard) {
      if (!spec.startsWith(alias.prefix) || !spec.endsWith(alias.suffix)) continue;
      if (spec.length < alias.prefix.length + alias.suffix.length) continue;
      const wildcardEnd = alias.suffix.length > 0 ? spec.length - alias.suffix.length : spec.length;
      const matched = spec.slice(alias.prefix.length, wildcardEnd);
      for (const target of alias.targets) {
        targets.push(posix.normalize(target.replace('*', matched)));
      }
    } else if (spec === alias.prefix) {
      for (const target of alias.targets) {
        targets.push(posix.normalize(target));
      }
    }
  }
  return targets;
}

function resolveWorkspacePackageTarget(spec, workspacePackages) {
  if (!(workspacePackages instanceof Map) || workspacePackages.size === 0) return null;
  const directDir = workspacePackages.get(spec);
  if (typeof directDir === 'string' && directDir.length > 0) return posix.normalize(directDir);
  for (const [pkgName, pkgDirRel] of workspacePackages.entries()) {
    if (spec.startsWith(`${pkgName}/`)) {
      return posix.normalize(posix.join(pkgDirRel, spec.slice(pkgName.length + 1)));
    }
  }
  return null;
}

function resolveImportCandidateTargets(relPath, specifier, pathAliases, workspacePackages) {
  const spec = String(specifier ?? '').trim();
  if (!spec) return [];
  if (spec.startsWith('./') || spec.startsWith('../')) {
    return [posix.normalize(posix.join(posix.dirname(relPath), spec))];
  }
  const candidates = [];
  if (Array.isArray(pathAliases) && pathAliases.length > 0) {
    candidates.push(...resolveAliasTargets(spec, pathAliases));
  }
  const workspaceTarget = resolveWorkspacePackageTarget(spec, workspacePackages);
  if (workspaceTarget) candidates.push(workspaceTarget);
  return candidates;
}

function matchesForbiddenImportRule({ relPath, specifier, pair, pathAliases, workspacePackages }) {
  if (!matchesImportBoundaryPrefix(relPath, pair.from)) return false;
  if (matchesImportBoundaryPrefix(specifier, pair.to)) return true;
  const candidates = resolveImportCandidateTargets(relPath, specifier, pathAliases, workspacePackages);
  return candidates.some((candidate) => matchesImportBoundaryPrefix(candidate, pair.to));
}

function collectRuleImportViolations({ rule, normalizedRel, imports, violations, pathAliases, workspacePackages }) {
  if (rule.level !== 'hard' || !Array.isArray(rule.forbidImports) || rule.forbidImports.length === 0) {
    return;
  }
  for (const specifier of imports) {
    for (const pair of rule.forbidImports) {
      if (matchesForbiddenImportRule({ relPath: normalizedRel, specifier, pair, pathAliases, workspacePackages })) {
        violations.add(
          `Violação de ${rule.id} ([forbid-import]): ${normalizedRel} importa '${specifier}' (fronteira proibida: ${pair.from} -> ${pair.to}).`,
        );
      }
    }
  }
}

/**
 * Avalia fronteiras `[forbid-import: origem -> destino]` das regras `hard` de ARCHITECTURE.md
 * sobre os imports já extraídos via AST de um arquivo, incluindo imports relativos,
 * aliases `tsconfig.json` e pacotes de monorepo.
 * @param {{
 *   rules: Array<{ id: string, level: string, forbidImports?: Array<{ from: string, to: string }> }>,
 *   relPath: string,
 *   imports: string[],
 *   pathAliases?: Array<{ prefix: string, suffix: string, hasWildcard: boolean, targets: string[] }>,
 *   workspacePackages?: Map<string, string> | null,
 * }} options
 * @returns {string[]}
 */
export function findForbiddenImportViolations({
  rules,
  relPath,
  imports,
  pathAliases = [],
  workspacePackages = null,
}) {
  if (!Array.isArray(rules) || rules.length === 0 || !Array.isArray(imports) || imports.length === 0) {
    return [];
  }
  const normalizedRel = String(relPath ?? '').replaceAll('\\', '/');
  const violations = new Set();
  for (const rule of rules) {
    collectRuleImportViolations({ rule, normalizedRel, imports, violations, pathAliases, workspacePackages });
  }
  return [...violations].sort(compareCodeUnits);
}
