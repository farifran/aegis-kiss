import { resolve } from 'node:path';
import { canonicalDigest, escapeRegex } from './canonical_json.mjs';
import { defaultMaxSafeReadBytes, readSafeUtf8Text } from './safe_fs.mjs';

const bulletRulePattern = /^\s*[-*]\s+(?:`|\*\*)?([A-Z][A-Z0-9_-]+)(?:`|\*\*)?\s*[([]\s*(hard|default)\s*[)\]]\s*(?:\[\s*forbid\s*:\s*([^\]]+)\])?\s*:\s*(.+)$/iu;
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

export function parseArchitectureRuleLine(line) {
  const match = line.match(bulletRulePattern);
  if (!match || !match[1] || !match[2] || !match[4]) return null;
  const forbid = match[3]
    ? [...new Set(match[3].split(',').map((s) => s.trim().replace(/^`|`$/gu, '')).filter(Boolean))]
    : [];
  return {
    id: match[1].toUpperCase(),
    level: match[2].toLowerCase(),
    forbid,
    statement: match[4].trim(),
  };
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

function findFirstCheckViolation(line, lineNumber, { ruleId, token, regex }) {
  for (const match of line.matchAll(regex)) {
    if (match.index === undefined) continue;
    if (isNegatedTokenMatch(line, match.index)) continue;
    return `Violação de ${ruleId} em contract.md:L${lineNumber}: termo proibido '${token}' citado fora de contexto de negação/exclusão.`;
  }
  return null;
}

/**
 * Verifica violações mecânicas de regras `hard` de ARCHITECTURE.md no contract.md:
 * - tokens declarados em `[forbid: ...]` em qualquer regra `hard` (ex.: innerHTML, eval, Date.now());
 * - fallback retrocompatível para `DETERMINISTIC-TIME` (`Date.now()` / `new Date()`).
 * Ignora menções precedidas por negação/exclusão explícita na mesma cláusula ou em linhas "Fora do escopo".
 */
export function findContractArchitectureViolations(rules, contractMarkdown) {
  const errors = [];
  if (!Array.isArray(rules) || rules.length === 0) return errors;

  const checks = buildRuleChecks(rules);
  if (checks.length === 0) return errors;

  const lines = contractMarkdown.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (outOfScopePrefixPattern.test(line)) continue;
    for (const check of checks) {
      const violation = findFirstCheckViolation(line, i + 1, check);
      if (violation) errors.push(violation);
    }
  }

  return errors;
}

/** Digest das regras parseadas (não do texto bruto): comentário/formatação não invalidam o selo. */
export function computeArchitectureDigest(repositoryRoot) {
  return canonicalDigest(loadArchitectureRules(repositoryRoot));
}
