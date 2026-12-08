import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { escapeRegex } from './canonical_json.mjs';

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

/**
 * Lê regras compactas (`- `ID` [hard|default] [forbid: tok1, tok2]: texto`) diretamente de ARCHITECTURE.md.
 * Fonte única humana, sem espelho JSON nem heurística de palavras-chave.
 */
export function loadArchitectureRules(repositoryRoot) {
  if (!repositoryRoot) return [];
  const archPath = resolve(repositoryRoot, 'ARCHITECTURE.md');
  if (!existsSync(archPath)) return [];

  const rules = [];
  const withoutComments = readFileSync(archPath, 'utf8')
    .replace(/\r\n?/gu, '\n')
    .replace(/<!--[\s\S]*?-->/gu, '');
  const lines = withoutComments.split('\n');
  let activeFence = null;
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/u);
    if (fenceMatch && fenceMatch[1]) {
      const fenceSeq = fenceMatch[1];
      const marker = fenceSeq[0];
      if (!activeFence) {
        activeFence = { marker, length: fenceSeq.length };
      } else if (marker === activeFence.marker && fenceSeq.length >= activeFence.length) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence) continue;
    const match = line.match(bulletRulePattern);
    if (!match || !match[1] || !match[2] || !match[4]) continue;
    const forbid = match[3]
      ? [...new Set(match[3].split(',').map((s) => s.trim().replace(/^`|`$/gu, '')).filter(Boolean))]
      : [];
    rules.push({
      id: match[1].toUpperCase(),
      level: match[2].toLowerCase(),
      forbid,
      statement: match[4].trim(),
    });
  }
  return rules;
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

  const checks = [];
  for (const rule of rules) {
    if (rule.level !== 'hard') continue;
    const tokens = Array.isArray(rule.forbid) && rule.forbid.length > 0
      ? rule.forbid
      : ((rule.id.includes('DETERMINISTIC-TIME') || /date\.now/iu.test(rule.statement))
        ? ['Date.now()', 'new Date()']
        : []);
    for (const token of tokens) {
      const regex = buildForbiddenTokenRegex(token);
      if (regex) checks.push({ ruleId: rule.id, token, regex });
    }
  }
  if (checks.length === 0) return errors;

  const lines = contractMarkdown.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (outOfScopePrefixPattern.test(line)) continue;
    for (const { ruleId, token, regex } of checks) {
      for (const match of line.matchAll(regex)) {
        if (match.index === undefined) continue;
        // Isola a cláusula anterior sem quebrar identificadores (Date.now()) nem caminhos (src/clock.ts)
        const before = line.slice(0, match.index);
        const lastClause = before.split(/;|\.(?:\s+|$)/u).at(-1) ?? '';
        const negMatch = lastClause.match(negationBeforeTokenPattern);
        if (negMatch && negMatch.index !== undefined) {
          const between = lastClause.slice(negMatch.index + negMatch[0].length);
          if (!affirmativeVerbPattern.test(between)) continue;
        }
        errors.push(`Violação de ${ruleId} em contract.md:L${i + 1}: termo proibido '${token}' citado fora de contexto de negação/exclusão.`);
        break;
      }
    }
  }

  return errors;
}
