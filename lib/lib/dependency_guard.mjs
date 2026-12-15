/**
 * Guarda mecânico para a regra [hard] `DEPENDENCY-FREEZE` do ARCHITECTURE.md.
 *
 * - Comparação semântica exata apenas em `package.json` (seções de dependência),
 *   permitindo edições em `scripts`, `version`, etc. sem `--allow-outside`.
 * - Demais manifestos e lockfiles (`pyproject.toml`, `requirements*.txt`,
 *   `package-lock.json`, etc.) ficam congelados por arquivo inteiro.
 * - Ignora caminhos de teste/fixture e respeita exceção humana via `--allow-outside`.
 */
import { canonicalDigest, isPlainObject } from './canonical_json.mjs';
import { isProductTestPath } from './workspace_observer.mjs';

export const dependencyManifestFiles = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json',
  'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'pyproject.toml', 'requirements.txt', 'constraints.txt', 'setup.py', 'setup.cfg',
  'Pipfile', 'Pipfile.lock', 'poetry.lock', 'uv.lock',
  'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum',
  'deno.json', 'deno.lock', 'composer.json', 'composer.lock',
  'Gemfile', 'Gemfile.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts',
]);

const requirementsVariantPattern = /^requirements[-_.][\w.-]+\.txt$/iu;
const fixtureOrTestDirSegments = new Set([
  'test', 'tests', 'fixture', 'fixtures', '__fixtures__', '__mocks__', 'testdata',
]);
const packageDependencyKeys = [
  'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies',
  'overrides', 'resolutions', 'bundledDependencies', 'bundleDependencies',
];

/**
 * Fonte única usada por `dependency_guard` e por `inspectHarnessDiagnostics` (`aegis status`).
 * @param {{ id?: string, level?: string, statement?: string } | null | undefined} rule
 */
export function isDependencyFreezeRule(rule) {
  if (!rule || typeof rule !== 'object') return false;
  return /DEPENDENCY/i.test(String(rule.id ?? ''))
    && /freeze|congelad/i.test(`${rule.id ?? ''} ${rule.statement ?? ''}`);
}

function findDependencyFreezeRule(rules) {
  if (!Array.isArray(rules)) return null;
  return rules.find((r) => r?.level === 'hard' && isDependencyFreezeRule(r)) ?? null;
}

/**
 * @param {string} relPath
 */
export function isDependencyManifestPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return false;
  const normalized = relPath.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (isProductTestPath(normalized)) return false;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return false;
  for (const dir of parts.slice(0, -1)) {
    if (fixtureOrTestDirSegments.has(dir.toLowerCase())) return false;
  }
  const base = parts.at(-1) ?? '';
  return dependencyManifestFiles.has(base) || requirementsVariantPattern.test(base);
}

function extractPackageDependencySlice(rawText) {
  if (rawText === null || rawText === undefined) return { ok: true, slice: {} };
  if (typeof rawText !== 'string') return { ok: false, slice: null };
  try {
    const parsed = JSON.parse(rawText);
    if (!isPlainObject(parsed)) return { ok: false, slice: null };
    /** @type {Record<string, unknown>} */
    const slice = {};
    for (const key of packageDependencyKeys) {
      if (parsed[key] !== undefined) slice[key] = parsed[key];
    }
    return { ok: true, slice };
  } catch {
    return { ok: false, slice: null };
  }
}

/**
 * Compara apenas as seções de dependência de `package.json` via JSON canônico.
 * Fail-closed se a versão base ou atual não for JSON objeto válido.
 * @param {{ baseText: string | null, currentText: string | null }} options
 * @returns {{ changed: boolean, reason: 'invalid_json' | 'dependencies_changed' | null }}
 */
export function hasPackageJsonDependencyChange({ baseText, currentText }) {
  const base = extractPackageDependencySlice(baseText);
  const current = extractPackageDependencySlice(currentText);
  if (!base.ok || !current.ok) return { changed: true, reason: 'invalid_json' };
  const changed = canonicalDigest(base.slice) !== canonicalDigest(current.slice);
  return { changed, reason: changed ? 'dependencies_changed' : null };
}

function evaluatePackageJsonEntry(rel, readBaseFile, readCurrentFile) {
  const baseRead = readBaseFile(rel);
  const currentRead = readCurrentFile(rel);
  if (!baseRead?.ok || !currentRead?.ok) {
    return `DEPENDENCY-FREEZE: não foi possível inspecionar ${rel} de forma segura (fail-closed; use --allow-outside para autorizar explicitamente).`;
  }
  const diff = hasPackageJsonDependencyChange({ baseText: baseRead.text, currentText: currentRead.text });
  if (!diff.changed) return null;
  if (diff.reason === 'invalid_json') {
    return `DEPENDENCY-FREEZE: ${rel} contém JSON inválido e não pôde ser verificado (fail-closed; corrija o JSON ou autorize via --allow-outside).`;
  }
  return `DEPENDENCY-FREEZE: dependências alteradas em ${rel} sem exceção humana registrada (use --allow-outside para autorizar explicitamente).`;
}

function evaluateManifestEntry(rel, { canInspectPackageJson, readBaseFile, readCurrentFile }) {
  const baseName = rel.replaceAll('\\', '/').split('/').at(-1) ?? '';
  if (baseName === 'package.json' && canInspectPackageJson) {
    return evaluatePackageJsonEntry(rel, readBaseFile, readCurrentFile);
  }
  return `DEPENDENCY-FREEZE: ${rel} alterado sem exceção humana registrada (use --allow-outside para autorizar explicitamente).`;
}

/**
 * @param {{
 *   rules: Array<{ id: string, level: string, statement: string }>,
 *   changedFiles: string[],
 *   allowedOutsideFiles?: string[],
 *   readBaseFile?: ((relPath: string) => { ok: boolean, text: string | null }) | null,
 *   readCurrentFile?: ((relPath: string) => { ok: boolean, text: string | null }) | null,
 * }} options
 */
export function checkDependencyFreeze({
  rules,
  changedFiles,
  allowedOutsideFiles = [],
  readBaseFile = null,
  readCurrentFile = null,
}) {
  if (!findDependencyFreezeRule(rules)) return { applicable: false, violations: [] };

  const allowed = new Set(Array.isArray(allowedOutsideFiles) ? allowedOutsideFiles : []);
  const canInspectPackageJson = typeof readBaseFile === 'function' && typeof readCurrentFile === 'function';
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  const violations = [];

  for (const rel of files) {
    if (!isDependencyManifestPath(rel) || allowed.has(rel)) continue;
    const msg = evaluateManifestEntry(rel, { canInspectPackageJson, readBaseFile, readCurrentFile });
    if (msg) violations.push(msg);
  }

  return { applicable: true, violations };
}
