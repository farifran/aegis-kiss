import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { findContractArchitectureViolations, loadArchitectureRules } from './architecture_rules.mjs';
import { escapeRegex, sha256 } from './canonical_json.mjs';
import {
  inspectWorkspaceFreshness,
  isEditableProductPath,
  isPathCovered,
  isProductTestPath,
  isProtectedPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveSourceRoots,
  writeFileAtomic,
} from './workspace_observer.mjs';
import { extractFileSymbols } from './workspace_skeleton.mjs';

const forbiddenPathPattern = /(?:\/etc\/|\/proc\/|\/sys\/|~\/|\.\.\/)/u;
const outOfScopeLinePattern = /^\s*[-*]?\s*(?:\*\*)?(?:fora do escopo|out of scope)\b/iu;
const readOnlyLinePattern = /\b(?:inalterad[oa]|read-only|somente leitura)\b/iu;
const pendingMarkerCaseInsensitivePattern = /(?:\[\s*pendente\b|\bpending_q\d+\b|\btbd\b|\bfixme\b|\ba\s+definir\b|\btodo\s*:)/iu;
const pendingTodoCaseSensitivePattern = /\bTODO\b/u;
const newFileHintPattern = /(?:\[novo\]|\(novo\)|\[new\]|\(new\)|novo arquivo|new file)/iu;
const adjacentNewTagAfterPattern = /^[\s`'")\],:-]*(?:\[novo\]|\(novo\)|\[new\]|\(new\))/iu;
const adjacentNewTagBeforePattern = /(?:\[novo\]|\(novo\)|\[new\]|\(new\))[\s`'"([,:-]*$/iu;
const executableCodeExtPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const separateTestDirPattern = /(?:^|\/)(?:tests?|__tests__)\//iu;
const ignoredScanDirs = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.vite', '.turbo']);
const targetHeadingPattern = /(?:arquivos|caminhos|files|paths|superf[ií]cie)/iu;
const casesHeadingPattern = /(?:casos|provas?|cen[aá]rios|aceita[cç][aã]o|tests?|acceptance)/iu;
const gitShaPattern = /^[0-9a-f]{7,64}$/iu;
const symbolBeforeRefPattern = /`([A-Za-z_$][A-Za-z0-9_$]{2,})(?:[^`]*)`\s*\(\s*`?$/u;
const knownFileExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|yml|yaml|toml|sh|bash|py|sql|env|lock|txt|cfg|ini|css|html|xml)$/iu;
const knownRootFilenamePattern = /^(?:Dockerfile|Makefile|Procfile|aegis|LICENSE|README|CHANGELOG)$/u;
const contractStampSchema = 'aegis.contract_verified.v1';

function hasPendingMarker(line) {
  return pendingMarkerCaseInsensitivePattern.test(line) || pendingTodoCaseSensitivePattern.test(line);
}

function sameRoots(left, right) {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((item, idx) => item === right[idx]);
}

export function resolveGitHeadSha(repositoryRoot) {
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return gitShaPattern.test(out) ? out : null;
  } catch {
    return null;
  }
}

function buildRootPrefixAlternation(roots) {
  return [...new Set(roots.filter(Boolean))].map(escapeRegex).join('|');
}

export function computeContractDigest(contractText) {
  return sha256(String(contractText ?? ''));
}

/**
 * @param {{
 *   stampPath: string,
 *   contractText: string,
 *   sourceRoots: Iterable<string>,
 *   authorizedPaths: Iterable<string>,
 *   baseCommitSha?: string | null,
 * }} options
 */
export async function writeContractVerificationStamp({
  stampPath,
  contractText,
  sourceRoots,
  authorizedPaths,
  baseCommitSha = null,
}) {
  if (existsSync(stampPath) && lstatSync(stampPath).isSymbolicLink()) {
    throw new Error('unsafe_contract_stamp_symlink');
  }
  const normalizedBaseSha = typeof baseCommitSha === 'string' && gitShaPattern.test(baseCommitSha.trim())
    ? baseCommitSha.trim()
    : null;
  await writeFileAtomic(stampPath, `${JSON.stringify({
    schema: contractStampSchema,
    contractDigest: computeContractDigest(contractText),
    sourceRoots: [...sourceRoots],
    authorizedPaths: [...authorizedPaths],
    baseCommitSha: normalizedBaseSha,
  }, null, 2)}\n`);
}

export function clearContractVerificationStamp(stampPath) {
  let stats;
  try {
    stats = lstatSync(stampPath);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  rmSync(stampPath, { force: true });
}

export function readContractVerificationStamp(stampPath) {
  let stats;
  try {
    stats = lstatSync(stampPath);
  } catch {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return null;
  try {
    const parsed = JSON.parse(readFileSync(stampPath, 'utf8'));
    if (parsed?.schema !== contractStampSchema || typeof parsed.contractDigest !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   stampPath?: string | null,
 *   sourceRoots?: string[] | null,
 * }} options
 */
export function validateContractStamp({ repositoryRoot, contractPath, stampPath = null, sourceRoots = null }) {
  const fail = (reason) => ({ ok: false, reason, stamp: null, contractText: null, baseCommitSha: null });
  const contractRead = readSafeContractText(contractPath);
  if (contractRead.status === 'MISSING') {
    return fail('Sem contract.md ativo; crie .harness/runtime/contract.md e valide via ./aegis verify-contract.');
  }
  if (contractRead.status !== 'OK') return fail('contract.md inválido, symlink ou fora do repositório.');

  const stamp = readContractVerificationStamp(stampPath ?? resolve(dirname(contractPath), 'contract-verified.json'));
  if (!stamp) {
    return fail('contract.md ainda não foi validado (selo ausente ou inválido); rode ./aegis verify-contract antes de editar ou checar arquivos de produto.');
  }
  if (stamp.contractDigest !== computeContractDigest(contractRead.text)) {
    return fail('contract.md foi alterado após validação; rode ./aegis verify-contract novamente.');
  }
  if (!sameRoots(stamp.sourceRoots, resolveSourceRoots(repositoryRoot, sourceRoots))) {
    return fail('Raízes de produto mudaram desde a validação do contrato; rode ./aegis verify-contract novamente.');
  }

  let baseCommitSha = null;
  if (typeof stamp.baseCommitSha === 'string' && stamp.baseCommitSha.trim()) {
    const sha = stamp.baseCommitSha.trim();
    if (!gitShaPattern.test(sha)) {
      return fail('Selo contract-verified.json contém baseCommitSha inválido; rode ./aegis brief e ./aegis verify-contract novamente.');
    }
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: repositoryRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return fail(`Commit base ${sha.slice(0, 12)} não é mais ancestral de HEAD (amend/rebase detectado); rode ./aegis brief e ./aegis verify-contract novamente.`);
    }
    baseCommitSha = sha;
  }

  return { ok: true, reason: null, stamp, contractText: contractRead.text, baseCommitSha };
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
    const fm = line.match(/^\s*(`{3,}|~{3,})/u);
    if (fm && fm[1]) {
      const fenceSeq = fm[1];
      if (!fence) fence = { marker: fenceSeq[0], length: fenceSeq.length };
      else if (fenceSeq[0] === fence.marker && fenceSeq.length >= fence.length) fence = null;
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

function collectSectionLines(sections, headingPattern, { includeSubheadings = false } = {}) {
  const singleDocTitle = sections.filter((s) => s.level === 1).length === 1 && sections.some((s) => s.level === 2);
  const tiers = [
    (s) => s.level > 0 && s.level <= 2 && !(singleDocTitle && s.level === 1),
    (s) => s.level === 1,
    (s) => s.level >= 3,
  ];
  for (const predicate of tiers) {
    const collected = [];
    let matched = false;
    for (let i = 0; i < sections.length; i += 1) {
      const s = sections[i];
      if (!s.heading || !predicate(s) || !headingPattern.test(s.heading)) continue;
      matched = true;
      collected.push(...s.lines);
      while (i + 1 < sections.length && sections[i + 1].level > s.level) {
        i += 1;
        if (includeSubheadings && sections[i].heading) collected.push(sections[i].heading);
        collected.push(...sections[i].lines);
      }
    }
    if (matched) return collected;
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

function cleanPathToken(raw) {
  return raw
    .trim()
    .replace(/^['"`(]+/u, '')
    .replace(/[.,;:!?)'"`]+$/u, '')
    .replace(/:L?\d+(?:-L?\d+)?$/u, '');
}

const knownDirPrefixPattern = /^(?:\.{1,2}\/|\/|(?:src|app|lib|test|tests|scripts|docs|packages|config|governance|bin|cmd|pkg|internal|\.github|\.harness)\/)/iu;

function looksLikePathCandidate(token, repositoryRoot, { quoted = false } = {}) {
  if (!token || token === '/' || token.includes(' ') || /^https?:\/\//iu.test(token)) return false;
  if (/^\.{2,}$/u.test(token)) return token === '..';
  if (/^\.[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/u.test(token)) return true;
  if (knownFileExtensionPattern.test(token) || knownRootFilenamePattern.test(token)) return true;
  if (token.includes('/')) {
    if (quoted) return true;
    if (token.endsWith('/') || knownDirPrefixPattern.test(token)) return true;
    if (repositoryRoot && existsSync(resolve(repositoryRoot, token))) return true;
    return false;
  }
  if (repositoryRoot && existsSync(resolve(repositoryRoot, token))) return true;
  return false;
}

function extractTargetSectionCandidates(line, repositoryRoot) {
  const candidates = [];
  const seen = new Set();
  const add = (raw, quoted) => {
    const cleaned = cleanPathToken(raw);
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

  const rootAlt = buildRootPrefixAlternation(sourceRoots);
  if (!rootAlt) return { authorizedPaths: [], newPaths: [] };
  const authPathPattern = new RegExp(`(?<![A-Za-z0-9_./-])((?:${rootAlt})\\/[A-Za-z0-9_./-]+)`, 'gu');

  const linesToScan = targetLines !== null ? targetLines : markdown.split('\n');
  for (const line of linesToScan) {
    if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) {
      continue;
    }
    const isNewLine = newFileHintPattern.test(line);
    for (const match of line.matchAll(authPathPattern)) {
      const cleaned = match[1].replace(/[.,;:!?)]+$/u, '');
      if (!cleaned || cleaned.endsWith('/')) continue;
      const resolvedPath = repositoryRoot
        ? normalizeRepoRelativePath(repositoryRoot, cleaned)
        : cleaned.replace(/^\.\//u, '');
      if (!resolvedPath || !isEditableProductPath(resolvedPath, sourceRoots, effectiveProtected)) continue;
      if (sourceRoots.includes(resolvedPath)) continue;
      authorized.add(resolvedPath);
      if (isNewLine) newPaths.add(resolvedPath);
    }
  }

  return {
    authorizedPaths: [...authorized].sort(),
    newPaths: [...newPaths].sort(),
  };
}

function assertInsideRepo(repositoryRoot, relPath) {
  const realRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
  const abs = resolve(realRoot, relPath);
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (!abs.startsWith(prefix)) return null;
  if (existsSync(abs)) {
    const realAbs = realpathSync(abs);
    if (!realAbs.startsWith(prefix)) return null;
  }
  return abs;
}

export function readSafeContractText(contractPath) {
  let stats;
  try {
    stats = lstatSync(contractPath);
  } catch {
    return { status: 'MISSING', text: null };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return { status: 'SYMLINK_OR_INVALID', text: null };
  }
  return { status: 'OK', text: readFileSync(contractPath, 'utf8').replace(/\r\n?/gu, '\n') };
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

function collectContractPreflightWarnings({ repositoryRoot, targetLines, authorizedPaths, sourceRoots, protectedPaths }) {
  const out = [];
  const rootAlt = buildRootPrefixAlternation(sourceRoots);
  if (targetLines && rootAlt) {
    const pathRe = new RegExp(`(?<![A-Za-z0-9_./-])((?:${rootAlt})\\/[A-Za-z0-9_./-]+)`, 'gu');
    const warned = new Set();
    for (const line of targetLines) {
      if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) continue;
      const matches = [...line.matchAll(pathRe)];
      const lineHasNew = newFileHintPattern.test(line);
      matches.forEach((m, i) => {
        const refPath = m[1].replace(/[.,;:!?)]+$/u, '');
        if (!refPath || refPath.endsWith('/')) return;
        const after = line.slice(m.index + m[0].length, matches[i + 1]?.index ?? line.length);
        const before = line.slice(i > 0 ? matches[i - 1].index + matches[i - 1][0].length : 0, m.index);
        if (!((matches.length === 1 && lineHasNew) || adjacentNewTagAfterPattern.test(after) || adjacentNewTagBeforePattern.test(before))) return;
        const norm = normalizeRepoRelativePath(repositoryRoot, refPath);
        const abs = norm && !warned.has(norm) ? assertInsideRepo(repositoryRoot, norm) : null;
        if (abs && existsSync(abs)) {
          warned.add(norm);
          out.push(`Arquivo marcado como [novo] em ## Arquivos já existe no disco: \`${norm}\` (remova [novo] se for edição ou verifique para não sobrescrever).`);
        }
      });
    }
  }

  const execProd = authorizedPaths.filter((p) => executableCodeExtPattern.test(p) && !isProductTestPath(p));
  if (execProd.length === 0 || authorizedPaths.some(isProductTestPath)) return out;
  const existingTests = listProductTestPaths(repositoryRoot, sourceRoots, protectedPaths);
  if (existingTests.length === 0) return out;

  const stems = new Set(execProd.flatMap((p) => {
    const stem = basename(p, extname(p)).toLowerCase();
    const parent = basename(dirname(p)).toLowerCase();
    return parent && parent !== '.' ? [stem, `${parent}.${stem}`] : [stem];
  }));
  const related = existingTests.filter((tp) => !isPathCovered(tp, authorizedPaths)
    && stems.has(basename(tp).replace(/\.(?:test|spec)\.[^.]+$/iu, '').toLowerCase()));
  if (related.length > 0) {
    out.push(`Teste(s) relacionado(s) fora do diretório de produção não listado(s) em ## Arquivos: ${related.slice(0, 4).map((p) => `\`${p}\``).join(', ')} — inclua em ## Arquivos para evitar bloqueio no guard-path.`);
  } else if (existingTests.every((tp) => separateTestDirPattern.test(tp))) {
    out.push('Nenhum arquivo de teste listado em ## Arquivos; este repositório concentra testes em diretório separado (fora da cobertura automática de testes companheiros) — inclua o arquivo *.test.* alvo para evitar bloqueio no guard-path.');
  }
  return out;
}

/**
 * Verificação puramente mecânica do contract.md (0 tokens):
 * - seções mínimas obrigatórias + casos Dado/Quando/Então;
 * - zero marcadores pendentes ([PENDENTE], PENDING_Q*, TBD, TODO);
 * - fronteira unificada com guard-path e check (somente arquivos dentro de effectiveRoots em ## Arquivos);
 * - existência física de arquivos e faixas path:Ln-Lm nas raízes de produto (salvo skipFileLineChecks).
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   expectedSnapshotDigest?: string | null,
 *   sourceRoots?: string[] | null,
 *   skipFileLineChecks?: boolean,
 * }} options
 */
export function verifyContractMarkdown({
  repositoryRoot,
  contractPath,
  expectedSnapshotDigest = null,
  sourceRoots = null,
  skipFileLineChecks = false,
}) {
  const errors = [];
  const warnings = [];

  const contractRead = readSafeContractText(contractPath);
  if (contractRead.status === 'MISSING') {
    return {
      ok: false,
      errors: [`Contrato não encontrado em ${contractPath}`],
      warnings,
      authorizedPaths: [],
      workspaceFreshness: 'NO_CONTRACT',
    };
  }
  if (contractRead.status !== 'OK') {
    return {
      ok: false,
      errors: ['Contrato não pode ser symlink ou não-arquivo.'],
      warnings,
      authorizedPaths: [],
      workspaceFreshness: 'NO_CONTRACT',
    };
  }

  const markdown = contractRead.text ?? '';
  if (markdown.trim().length === 0) {
    return {
      ok: false,
      errors: ['Contrato está vazio.'],
      warnings,
      authorizedPaths: [],
      workspaceFreshness: 'NO_CONTRACT',
    };
  }

  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const protectedPaths = loadProjectConfig(repositoryRoot).protectedPaths;
  const sections = splitMarkdownSections(markdown);
  const headings = sections.map((s) => s.heading);

  const hasScope = headings.some((h) => /(?:escopo|scope|objetivo)/iu.test(h));
  const targetLines = extractTargetSection(sections);
  const hasFiles = targetLines !== null;
  const hasCasesHeading = collectSectionLines(sections, casesHeadingPattern) !== null;

  if (!hasScope) errors.push('Seção obrigatória ausente: Escopo (ou Objetivo).');
  if (!hasFiles) errors.push('Seção obrigatória ausente: Arquivos-alvo (ex.: "## Arquivos").');
  if (!hasCasesHeading) errors.push('Seção obrigatória ausente: Casos de prova (Dado / Quando / Então).');

  // Casos falsificáveis Dado / Quando / Então (ou Given / When / Then) + IDs AC-*
  const completeScenarios = countContractScenarios(markdown);
  if (completeScenarios < 2) {
    errors.push(`Exige ao menos 2 cenários completos Dado:/Quando:/Então: (sucesso e falha/limite; use rótulos com ":" em linhas separadas, ex.: "- Dado: ... / - Quando: ... / - Então: ..."); encontrados: ${completeScenarios}.`);
  }
  const scenarioIds = extractScenarioIds(markdown);
  if (completeScenarios > 0 && scenarioIds.length < completeScenarios) {
    errors.push(`Exige ao menos 1 ID único AC-* por cenário em Casos de prova (${completeScenarios} cenário(s), ${scenarioIds.length} ID(s) AC-* encontrados).`);
  }

  // Pendências abertas
  const lines = markdown.split('\n');
  lines.forEach((line, idx) => {
    if (hasPendingMarker(line)) {
      errors.push(`Marcador pendente encontrado em contract.md:L${idx + 1}: "${line.trim().slice(0, 80)}"`);
    }
  });

  // Fronteira unificada (allowlist sobre effectiveRoots) na seção de arquivos-alvo
  if (targetLines) {
    for (const line of targetLines) {
      if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) continue;
      if (forbiddenPathPattern.test(line)) {
        errors.push(`Violação de fronteira na seção de arquivos: "${line.trim().slice(0, 80)}"`);
        continue;
      }
      for (const candidate of extractTargetSectionCandidates(line, repositoryRoot)) {
        if (candidate.endsWith('/')) {
          const normalizedDir = normalizeRepoRelativePath(repositoryRoot, candidate.slice(0, -1));
          if (!normalizedDir || !isEditableProductPath(normalizedDir, effectiveRoots, protectedPaths)) {
            errors.push(`Arquivo fora da fronteira de produto (${effectiveRoots.join(', ')}/) na seção de arquivos: "${candidate}"`);
          } else {
            errors.push(`Diretório genérico não permitido na seção de arquivos (liste arquivos específicos em ${effectiveRoots.join(', ')}/): "${candidate}"`);
          }
          continue;
        }
        const normalized = normalizeRepoRelativePath(repositoryRoot, candidate);
        if (!normalized || !isEditableProductPath(normalized, effectiveRoots, protectedPaths) || effectiveRoots.includes(normalized)) {
          errors.push(`Arquivo fora da fronteira de produto (${effectiveRoots.join(', ')}/) na seção de arquivos: "${candidate}"`);
        }
      }
    }
  }

  const { authorizedPaths, newPaths } = extractAuthorizedPaths(markdown, effectiveRoots, repositoryRoot, protectedPaths);
  if (hasFiles && authorizedPaths.length === 0) {
    errors.push(`Seção de arquivos não declara nenhum caminho autorizado dentro da fronteira (${effectiveRoots.join(', ')}/).`);
  }

  // Validação física de referências de produto (src|app|lib|AEGIS_SRC_DIRS/...:Ln-Lm)
  if (!skipFileLineChecks) {
    const newPathSet = new Set(newPaths);
    const lineCache = new Map();
    const symbolCache = new Map();
    const refRootAlt = buildRootPrefixAlternation([...effectiveRoots, 'src', 'app', 'lib']);
    const srcRefPattern = new RegExp(`\\b((?:${refRootAlt})\\/[A-Za-z0-9_./-]+)(?::L?(\\d+)(?:-L?(\\d+))?)?`, 'gu');
    const bareRootSet = new Set([...effectiveRoots, 'src', 'app', 'lib'].map((r) => `${r}/`));

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const lineIsNew = newFileHintPattern.test(line);
      for (const match of line.matchAll(srcRefPattern)) {
        const refPath = (match[1] ?? '').replace(/[.,;:!?)]+$/u, '');
        const startLine = match[2] ? Number.parseInt(match[2], 10) : null;
        const endLine = match[3] ? Number.parseInt(match[3], 10) : startLine;

        if (!refPath || bareRootSet.has(refPath)) continue;
        if (refPath.endsWith('/')) {
          const absDir = assertInsideRepo(repositoryRoot, refPath);
          if (!absDir || (!existsSync(absDir) && !lineIsNew)) {
            errors.push(`Diretório inexistente citado em contract.md:L${i + 1}: ${refPath}`);
          }
          continue;
        }

        const absPath = assertInsideRepo(repositoryRoot, refPath);
        if (!absPath) {
          errors.push(`Caminho inválido fora do repositório em contract.md:L${i + 1}: ${refPath}`);
          continue;
        }

        if (!existsSync(absPath)) {
          if (startLine !== null && endLine !== null) {
            errors.push(`Referência com linha para arquivo inexistente em contract.md:L${i + 1}: ${refPath}:L${startLine}`);
          } else if (!lineIsNew && !newPathSet.has(refPath)) {
            errors.push(`Arquivo inexistente sem marcação [novo] em contract.md:L${i + 1}: ${refPath}`);
          }
          continue;
        }

        const stats = lstatSync(absPath);
        if (stats.isSymbolicLink() || !stats.isFile()) {
          errors.push(`Referência aponta para symlink ou não-arquivo em contract.md:L${i + 1}: ${refPath}`);
          continue;
        }

        if (startLine !== null && endLine !== null) {
          if (!lineCache.has(refPath)) {
            lineCache.set(refPath, readFileSync(absPath, 'utf8').split('\n'));
          }
          const fileLines = lineCache.get(refPath);
          const totalLines = fileLines.length;
          if (startLine < 1 || endLine < startLine || endLine > totalLines) {
            errors.push(`Faixa de linhas inválida em contract.md:L${i + 1}: ${refPath}:L${startLine}${match[3] ? `-L${endLine}` : ''} (arquivo tem ${totalLines} linhas)`);
          } else {
            const beforeRef = line.slice(0, match.index);
            const symMatch = beforeRef.match(symbolBeforeRefPattern);
            if (symMatch) {
              const symbolName = symMatch[1];
              const sliceText = fileLines.slice(startLine - 1, endLine).join('\n');
              const escaped = escapeRegex(symbolName);
              const symRe = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'u');
              if (!symRe.test(sliceText)) {
                if (!symbolCache.has(refPath)) {
                  symbolCache.set(refPath, extractFileSymbols(refPath, fileLines.join('\n')));
                }
                const insideAstSpan = symbolCache.get(refPath).some((s) =>
                  s.name === symbolName && s.startLine <= startLine && endLine <= (s.endLine ?? s.startLine),
                );
                if (!insideAstSpan) {
                  errors.push(`Símbolo '${symbolName}' não encontrado em ${refPath}:L${startLine}${match[3] ? `-L${endLine}` : ''} (contract.md:L${i + 1})`);
                }
              }
            }
          }
        }
      }
    }

    warnings.push(...collectContractPreflightWarnings({
      repositoryRoot,
      targetLines,
      authorizedPaths,
      sourceRoots: effectiveRoots,
      protectedPaths,
    }));
  }

  // Regras hard de ARCHITECTURE.md (ex.: Date.now() implícito sob DETERMINISTIC-TIME)
  const archRules = loadArchitectureRules(repositoryRoot);
  errors.push(...findContractArchitectureViolations(archRules, markdown));

  const freshness = inspectWorkspaceFreshness(repositoryRoot, expectedSnapshotDigest);
  if (freshness.workspaceFreshness === 'CHANGED_SINCE_BASELINE') {
    warnings.push('Código de produto foi alterado desde o último ./aegis brief; rode ./aegis brief novamente se o contexto ficou defasado.');
  }

  const authorizedPathLineCounts = {};
  for (const relPath of authorizedPaths) {
    const absPath = assertInsideRepo(repositoryRoot, relPath);
    if (absPath && existsSync(absPath)) {
      try {
        const st = lstatSync(absPath);
        if (st.isFile() && !st.isSymbolicLink()) {
          authorizedPathLineCounts[relPath] = readFileSync(absPath, 'utf8').split('\n').length;
          continue;
        }
      } catch {
        // Fallback to null when unreadable
      }
    }
    authorizedPathLineCounts[relPath] = null;
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    authorizedPaths,
    authorizedPathLineCounts,
    scenarioCount: completeScenarios,
    contractText: markdown,
    sourceRoots: effectiveRoots,
    workspaceFreshness: freshness.workspaceFreshness,
  };
}
