/**
 * Verificações mecânicas de regras [hard] do ARCHITECTURE.md, avaliadas só no diff.
 *
 * Princípios (KISS, fail-closed):
 * - Cada check só roda quando a regra correspondente existe no ARCHITECTURE.md;
 *   projeto sem a regra não é afetado e não ganha estágio novo no `check`.
 * - Cada check só avalia arquivos alterados / linhas adicionadas; a dívida
 *   legada nunca é cobrada aqui (ela é reduzida por Fatias, não por ruído).
 * - Nada aqui prova o invariante completo (ex.: que o payload estava de fato
 *   criptografado); os checks são tripwires determinísticos para a violação
 *   óbvia, e o `aegis status` marca como `partial` o que é só parcial.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

/** Arquivos de manifesto de dependências cuja mudança é uma mudança de dependência. */
export const dependencyManifestFiles = new Set([
  'package.json', 'package-lock.json',
  'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'pyproject.toml', 'requirements.txt', 'Pipfile', 'Pipfile.lock',
  'poetry.lock', 'uv.lock', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum',
]);

const codeFilePattern = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/u;
const layerSegmentPattern = /(UI|Dom[ií]nio|Infra)\s*\(([^)]*)\)/gu;
const fileMentionPattern = /[\w./-]+\.(?:ts|tsx|js|mjs|cjs|mts|cts|py)\b/gu;

/**
 * @param {Array<{ id: string, level: string, statement: string }>} rules
 * @param {(rule: { id: string, level: string, statement: string }) => boolean} predicate
 */
export function findHardRule(rules, predicate) {
  if (!Array.isArray(rules)) return null;
  return rules.find((r) => r.level === 'hard' && predicate(r)) ?? null;
}

export function isDependencyFreezeRule(rule) {
  return /DEPENDENCY/i.test(rule.id) && /freeze|congelad/i.test(`${rule.id} ${rule.statement}`);
}

export function isLayeredArchitectureRule(rule) {
  return /LAYERED/i.test(rule.id) || /camadas|layers/i.test(rule.statement);
}

export function isEncryptedSyncRule(rule) {
  return /ENCRYPTED[-_ ]?SYNC/i.test(rule.id)
    || (/criptograf/i.test(rule.statement) && /sync|sincroniza/i.test(rule.statement));
}

export function isEmptyCatchRule(rule) {
  return /EMPTY[-_ ]?CATCH/i.test(rule.id)
    || (/catch/i.test(rule.statement) && /vazio/i.test(rule.statement));
}

/**
 * DEPENDENCY-FREEZE: qualquer manifesto alterado no diff sem exceção humana
 * registrada (via `--allow-outside`, que é como o humano autoriza tocar um
 * arquivo protegido) falha. Manifestos fora de `protectedPaths` (ex.:
 * requirements.txt, pyproject.toml) são o ganho real aqui: o `scope` não os
 * barraria, este check barra.
 */
/**
 * @param {{ rules: Array<{ id: string, level: string, statement: string }>, changedFiles: string[], allowedOutsideFiles?: string[] }} options
 */
export function checkDependencyFreeze({ rules, changedFiles, allowedOutsideFiles = [] }) {
  const rule = findHardRule(rules, isDependencyFreezeRule);
  if (!rule) return { applicable: false, violations: [] };
  const allowed = new Set(allowedOutsideFiles);
  const violations = [];
  for (const rel of changedFiles ?? []) {
    const base = rel.split('/').at(-1) ?? '';
    if (dependencyManifestFiles.has(base) && !allowed.has(rel)) {
      violations.push(`DEPENDENCY-FREEZE: ${rel} alterado sem exceção humana registrada (use --allow-outside para autorizar explicitamente).`);
    }
  }
  return { applicable: true, violations };
}

/**
 * Extrai as camadas do texto da regra LAYERED-ARCHITECTURE:
 * `UI (listeners/, render/) → Domínio (services/..., state.ts) → Infra (...)`.
 * Itens sem caminho (ex.: `DOM`) são ignorados; sem segmentos parseáveis,
 * retorna null (regra presente mas não mecanizável — sem falso positivo).
 */
export function parseLayeredArchitecture(statement) {
  const layers = { ui: [], domain: [], infra: [] };
  const keys = { UI: 'ui', 'Domínio': 'domain', 'Dominio': 'domain', Infra: 'infra' };
  let found = false;
  for (const match of String(statement ?? '').matchAll(layerSegmentPattern)) {
    const key = keys[match[1]] ?? keys[match[1]?.normalize('NFD').replace(/[\u0300-\u036f]/gu, '')];
    if (!key) continue;
    const items = (match[2] ?? '').split(',')
      .map((s) => s.trim().replace(/^`|`$/gu, '').replace(/^\.\//u, ''))
      .filter((s) => s.includes('/') || /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py)$/u.test(s));
    if (items.length > 0) {
      layers[key].push(...items);
      found = true;
    }
  }
  return found ? layers : null;
}

function matchesLayerItem(rel, item) {
  if (item.endsWith('/')) return rel.startsWith(item);
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py)$/u.test(item)) {
    return rel === item || rel.endsWith(`/${item}`);
  }
  return rel === item || rel.startsWith(`${item}/`);
}

export function classifyLayeredPath(rel, layers) {
  if (!layers) return null;
  const matches = [];
  for (const [layer, items] of Object.entries(layers)) {
    for (const item of items) {
      if (matchesLayerItem(rel, item)) matches.push({ layer, len: item.length });
    }
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => b.len - a.len);
  const best = matches[0];
  return best ? best.layer : null;
}

function resolveRelativeSpecifier(fromRel, specifier) {
  if (!specifier.startsWith('.')) return null;
  const fromDir = dirname(fromRel).replaceAll(sep, '/');
  const parts = (fromDir === '.' ? [] : fromDir.split('/')).concat(specifier.split('/'));
  const out = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

const importLinePattern = /^\s*(?:import\s+(?:[^'"]*?\s+from\s+)?|export\s+(?:[^'"]*?\s+from\s+)?)['"]([^'"]+)['"]/u;
const requirePattern = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/u;
const dynamicImportPattern = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/u;

function specifiersOnAddedLine(line) {
  const specs = [];
  const m = line.match(importLinePattern);
  if (m?.[1]) specs.push(m[1]);
  const r = line.match(requirePattern);
  if (r?.[1]) specs.push(r[1]);
  const d = line.match(dynamicImportPattern);
  if (d?.[1]) specs.push(d[1]);
  return specs;
}

function classifyImportTarget(resolved, layers) {
  if (!resolved) return null;
  const candidates = [resolved, `${resolved}.ts`, `${resolved}.tsx`, `${resolved}.js`, `${resolved}/index.ts`];
  for (const candidate of candidates) {
    const layer = classifyLayeredPath(candidate, layers);
    if (layer) return layer;
  }
  return null;
}

/**
 * LAYERED-ARCHITECTURE: imports relativos em linhas adicionadas que cruzam
 * camadas no sentido proibido (UI → Infra, Domínio → Infra, Domínio → UI).
 * UI → Domínio e qualquer import a partir de Infra são permitidos.
 */
export function checkLayeredImports({ rules, repositoryRoot, changedFiles, addedByFile }) {
  const rule = findHardRule(rules, isLayeredArchitectureRule);
  if (!rule) return { applicable: false, violations: [] };
  const layers = parseLayeredArchitecture(rule.statement);
  if (!layers) return { applicable: false, violations: [], note: 'LAYERED-ARCHITECTURE presente mas sem camadas parseáveis (UI (...)/Domínio (...)/Infra (...)); nada verificado.' };
  const violations = [];
  for (const rel of changedFiles ?? []) {
    if (!codeFilePattern.test(rel)) continue;
    const abs = resolve(repositoryRoot, rel);
    if (!existsSync(abs)) continue;
    const added = addedByFile?.get(rel);
    const lines = readFileSync(abs, 'utf8').split('\n');
    const fromLayer = classifyLayeredPath(rel, layers);
    if (!fromLayer) continue;
    lines.forEach((line, idx) => {
      const lineNum = idx + 1;
      if (added && !added.has(lineNum)) return;
      for (const spec of specifiersOnAddedLine(line)) {
        const targetLayer = classifyImportTarget(resolveRelativeSpecifier(rel, spec), layers);
        if (!targetLayer || targetLayer === fromLayer) continue;
        const forbidden = (fromLayer === 'ui' && targetLayer === 'infra')
          || (fromLayer === 'domain' && targetLayer !== 'domain');
        if (forbidden) {
          violations.push(`LAYERED-ARCHITECTURE: ${rel}:L${lineNum} importa de '${spec}' (${targetLayer}) a partir da camada ${fromLayer}; camadas permitidas: UI → Domínio, Infra → qualquer.`);
        }
      }
    });
  }
  return { applicable: true, violations };
}

/** Arquivos `.ts/.js/...` mencionados no texto de uma regra (ex.: sync.worker.ts). */
export function extractMentionedFiles(statement) {
  return new Set([...String(statement ?? '').matchAll(fileMentionPattern)].map((m) => m[0].replace(/^\.\//u, '')));
}

const sendPatterns = [
  { re: /\bfetch\s*\(/u, label: 'fetch(' },
  { re: /\bnew\s+WebSocket\s*\(/u, label: 'new WebSocket(' },
  { re: /\bnavigator\.sendBeacon\s*\(/u, label: 'navigator.sendBeacon(' },
  { re: /\bnew\s+XMLHttpRequest\s*\(/u, label: 'new XMLHttpRequest(' },
];
const cryptoPatterns = [
  { re: /\bcrypto\.subtle\.(?:encrypt|decrypt|generateKey|importKey)\s*\(/u, label: 'crypto.subtle.encrypt/decrypt' },
  { re: /\bsubtle\.(?:encrypt|decrypt|generateKey|importKey)\s*\(/u, label: 'subtle.encrypt/decrypt' },
];

function stripStrings(line) {
  return line.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/gu, "''");
}

/**
 * ENCRYPTED-SYNC (parcial, por desenho): chamadas de envio (`fetch`,
 * `WebSocket`, `sendBeacon`, `XMLHttpRequest`) e operações de criptografia
 * (`crypto.subtle.encrypt/decrypt/...`) em linhas adicionadas só são
 * permitidas em arquivos sancionados: mencionados na regra, na camada Infra
 * (quando há regra de camadas) ou `*.worker.*` / `*crypto*` (o módulo de
 * criptografia que o worker importa). `crypto.subtle.digest` (hash, não
 * criptografia) não é flagrado. `postMessage` é excluído de propósito: é o
 * canal worker↔página, e o destino não se decide estaticamente.
 * Não prova que o payload estava criptografado — só onde o envio/cripto vive.
 */
export function checkEncryptedSync({ rules, repositoryRoot, changedFiles, addedByFile }) {
  const rule = findHardRule(rules, isEncryptedSyncRule);
  if (!rule) return { applicable: false, violations: [] };
  const layeredRule = findHardRule(rules, isLayeredArchitectureRule);
  const layers = layeredRule ? parseLayeredArchitecture(layeredRule.statement) : null;
  const allowed = extractMentionedFiles(rule.statement);
  const violations = [];
  const isAllowedFile = (rel) => {
    if (allowed.has(rel)) return true;
    if (/\.worker\.(?:ts|tsx|js|mjs)$/u.test(rel)) return true;
    if (/(^|\/)crypto\.(?:ts|tsx|js|mjs)$/u.test(rel)) return true;
    if (layers && classifyLayeredPath(rel, layers) === 'infra') return true;
    return false;
  };
  for (const rel of changedFiles ?? []) {
    if (!codeFilePattern.test(rel)) continue;
    const abs = resolve(repositoryRoot, rel);
    if (!existsSync(abs)) continue;
    if (isAllowedFile(rel)) continue;
    const added = addedByFile?.get(rel);
    const lines = readFileSync(abs, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const lineNum = idx + 1;
      if (added && !added.has(lineNum)) return;
      const clean = stripStrings(line);
      for (const { re, label } of [...sendPatterns, ...cryptoPatterns]) {
        if (re.test(clean)) {
          violations.push(`ENCRYPTED-SYNC: ${rel}:L${lineNum} usa ${label} fora dos arquivos sancionados (mencionados na regra, camada Infra ou *.worker.*); envio/criptografia só via sync sancionado.`);
          break;
        }
      }
    });
  }
  return {
    applicable: true,
    violations,
    note: 'ENCRYPTED-SYNC é parcial por desenho: o check cobre onde envio/criptografia vivem no diff, não prova que o payload estava criptografado.',
  };
}

const emptyCatchSingleLine = /catch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/.*)?\}/u;
const emptyPromiseCatch = /\.catch\s*\(\s*(?:\(\s*\)\s*=>\s*\{\s*\}|\(\s*\)\s*=>\s*\(\s*\{\s*\}\s*\)|function\s*\(\s*\)\s*\{\s*\})\s*\)/u;
const catchOpenLine = /catch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/.*)?$/u;

function lineIsBlankOrComment(line) {
  const trimmed = line.trim();
  return trimmed === '' || trimmed.startsWith('//');
}

function isMultilineEmptyCatch(lines, startIdx) {
  let depth = 0;
  let sawOpen = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const clean = stripStrings(lines[i]);
    for (const ch of clean) {
      if (ch === '{') { depth += 1; sawOpen = true; }
      else if (ch === '}') depth -= 1;
    }
    if (sawOpen && depth === 0) {
      const inner = lines.slice(startIdx + 1, i);
      return inner.every(lineIsBlankOrComment);
    }
    if (i - startIdx > 40) return false;
  }
  return false;
}

/**
 * NO-EMPTY-CATCH: `catch {}` / `catch (e) {}` (uma linha ou multi-linha
 * vazio) e `.catch(() => {})` / `.catch(() => ({}))` em linhas adicionadas.
 * Bloco com comentário conta como intenção documentada, não como vazio.
 * Só vale para JS/TS; Python (`except: pass`) fica fora deste check.
 */
export function checkEmptyCatch({ rules, repositoryRoot, changedFiles, addedByFile }) {
  const rule = findHardRule(rules, isEmptyCatchRule);
  if (!rule) return { applicable: false, violations: [] };
  const violations = [];
  for (const rel of changedFiles ?? []) {
    if (!codeFilePattern.test(rel)) continue;
    const abs = resolve(repositoryRoot, rel);
    if (!existsSync(abs)) continue;
    const added = addedByFile?.get(rel);
    const lines = readFileSync(abs, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const lineNum = idx + 1;
      if (added && !added.has(lineNum)) return;
      const clean = stripStrings(line);
      if (emptyCatchSingleLine.test(clean)) {
        violations.push(`NO-EMPTY-CATCH: ${rel}:L${lineNum} tem catch vazio; registre, propague ou converta o erro no canal de erro do módulo.`);
      } else if (emptyPromiseCatch.test(clean)) {
        violations.push(`NO-EMPTY-CATCH: ${rel}:L${lineNum} tem .catch com callback vazio; registre, propague ou converta o erro no canal de erro do módulo.`);
      } else if (catchOpenLine.test(clean) && isMultilineEmptyCatch(lines, idx)) {
        violations.push(`NO-EMPTY-CATCH: ${rel}:L${lineNum} tem catch multi-linha vazio; registre, propague ou converta o erro no canal de erro do módulo.`);
      }
    });
  }
  return { applicable: true, violations };
}

/**
 * Orquestra os checks de arquitetura sobre o diff. Devolve um resultado por
 * regra; `applicable: false` significa "regra ausente ou não mecanizável" —
 * o chamador não deve criar estágio para esses.
 */
/**
 * @param {{ repositoryRoot: string, rules: Array<{ id: string, level: string, statement: string }>, changedFiles: string[], addedByFile: Map<string, Set<number> | null> | null, allowedOutsideFiles?: string[] }} options
 */
export function runArchitectureGuards({ repositoryRoot, rules, changedFiles, addedByFile, allowedOutsideFiles = [] }) {
  return {
    dependency: checkDependencyFreeze({ rules, changedFiles, allowedOutsideFiles }),
    layered: checkLayeredImports({ rules, repositoryRoot, changedFiles, addedByFile }),
    encryptedSync: checkEncryptedSync({ rules, repositoryRoot, changedFiles, addedByFile }),
    emptyCatch: checkEmptyCatch({ rules, repositoryRoot, changedFiles, addedByFile }),
  };
}
