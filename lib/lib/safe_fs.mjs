import { Buffer } from 'node:buffer';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, parse as parsePath, relative, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';

export const defaultMaxSafeReadBytes = 1_048_576;
export const defaultMaxDirtyDigestBytes = 4_194_304;
export const defaultMaxSkeletonReadBytes = 16_777_216;

const openReadFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

function getErrorCode(error) {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

function tryLstat(targetPath) {
  try {
    return { stat: lstatSync(targetPath), code: '' };
  } catch (error) {
    return { stat: null, code: getErrorCode(error) };
  }
}

function tryStat(targetPath) {
  try {
    return { stat: statSync(targetPath), code: '' };
  } catch (error) {
    return { stat: null, code: getErrorCode(error) };
  }
}

function isNonEmptySafeString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

function isSameOrInside(candidate, rootDir) {
  if (candidate === rootDir) return true;
  const prefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  return candidate.startsWith(prefix);
}

function failResolution(reason) {
  return {
    ok: false,
    reason,
    canonicalPath: null,
    relativePath: null,
    isLeafSymlink: false,
  };
}

function walkSegmentsNoSymlink(baseDir, segments, allowLeafSymlink) {
  let current = baseDir;
  let isLeafSymlink = false;
  for (let i = 0; i < segments.length; i += 1) {
    const part = segments[i];
    if (!part) continue;
    current = resolve(current, part);
    const { stat, code } = tryLstat(current);
    if (!stat) {
      if (code === 'ENOENT') break;
      return { ok: false, reason: 'stat_error', isLeafSymlink: false };
    }
    const isLeaf = i === segments.length - 1;
    if (stat.isSymbolicLink()) {
      if (isLeaf && allowLeafSymlink) {
        isLeafSymlink = true;
        continue;
      }
      return { ok: false, reason: isLeaf ? 'symlink_leaf' : 'symlink_ancestor', isLeafSymlink: false };
    }
    if (!isLeaf && !stat.isDirectory()) {
      return { ok: false, reason: 'ancestor_not_directory', isLeafSymlink: false };
    }
  }
  return { ok: true, reason: null, isLeafSymlink };
}

function computeRelativeUnderRoot(targetPath, repositoryRoot, realRoot) {
  if (!isAbsolute(targetPath)) {
    const absInReal = resolve(realRoot, targetPath);
    return isSameOrInside(absInReal, realRoot) ? relative(realRoot, absInReal) : null;
  }
  const absRawRoot = resolve(repositoryRoot);
  const absTarget = resolve(targetPath);
  if (isSameOrInside(absTarget, absRawRoot)) {
    return relative(absRawRoot, absTarget);
  }
  if (isSameOrInside(absTarget, realRoot)) {
    return relative(realRoot, absTarget);
  }
  return null;
}

function resolveWithExplicitRoot(targetPath, repositoryRoot, allowLeafSymlink) {
  if (!isNonEmptySafeString(repositoryRoot)) {
    return failResolution('invalid_repository_root');
  }
  const rootStat = tryStat(repositoryRoot);
  if (!rootStat.stat || !rootStat.stat.isDirectory()) {
    return failResolution('invalid_repository_root');
  }
  let realRoot;
  try {
    realRoot = realpathSync(repositoryRoot);
  } catch {
    return failResolution('invalid_repository_root');
  }

  const rel = computeRelativeUnderRoot(targetPath, repositoryRoot, realRoot);
  if (rel === null) {
    return failResolution('outside_repository_root');
  }
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  const walk = walkSegmentsNoSymlink(realRoot, segments, allowLeafSymlink);
  if (!walk.ok) {
    return failResolution(walk.reason ?? 'symlink_ancestor');
  }
  const portableRel = sep === '\\' ? rel.replaceAll('\\', '/') : rel;
  return {
    ok: true,
    reason: null,
    canonicalPath: rel ? resolve(realRoot, rel) : realRoot,
    relativePath: portableRel,
    isLeafSymlink: walk.isLeafSymlink,
  };
}

function resolveUnrootedHarnessPath(absTarget, parts, harnessIdx, allowLeafSymlink) {
  const parsed = parsePath(absTarget);
  const anchorDir = harnessIdx === 0 ? parsed.root : resolve(parsed.root, ...parts.slice(0, harnessIdx));
  const tailSegments = parts.slice(harnessIdx);
  const anchorStat = tryStat(anchorDir);
  if (!anchorStat.stat) {
    if (anchorStat.code === 'ENOENT') {
      return { ok: true, reason: null, canonicalPath: absTarget, relativePath: null, isLeafSymlink: false };
    }
    return failResolution('stat_error');
  }
  if (!anchorStat.stat.isDirectory()) {
    return failResolution('ancestor_not_directory');
  }
  let realAnchor;
  try {
    realAnchor = realpathSync(anchorDir);
  } catch {
    return failResolution('stat_error');
  }
  const walk = walkSegmentsNoSymlink(realAnchor, tailSegments, allowLeafSymlink);
  if (!walk.ok) {
    return failResolution(walk.reason ?? 'symlink_ancestor');
  }
  return {
    ok: true,
    reason: null,
    canonicalPath: resolve(realAnchor, ...tailSegments),
    relativePath: null,
    isLeafSymlink: walk.isLeafSymlink,
  };
}

function resolveUnrootedDirectPath(absTarget, allowLeafSymlink) {
  const parentDir = dirname(absTarget);
  const parentCheck = tryLstat(parentDir);
  if (parentCheck.stat) {
    if (parentCheck.stat.isSymbolicLink()) return failResolution('symlink_ancestor');
    if (!parentCheck.stat.isDirectory()) return failResolution('ancestor_not_directory');
  } else if (parentCheck.code !== 'ENOENT') {
    return failResolution('stat_error');
  }

  let canonicalPath = absTarget;
  if (parentCheck.stat) {
    try {
      canonicalPath = resolve(realpathSync(parentDir), basename(absTarget));
    } catch {
      return failResolution('stat_error');
    }
  }
  const leafCheck = tryLstat(canonicalPath);
  if (leafCheck.stat && leafCheck.stat.isSymbolicLink()) {
    if (!allowLeafSymlink) return failResolution('symlink_leaf');
    return { ok: true, reason: null, canonicalPath, relativePath: null, isLeafSymlink: true };
  }
  if (!leafCheck.stat && leafCheck.code !== 'ENOENT') {
    return failResolution('stat_error');
  }
  return { ok: true, reason: null, canonicalPath, relativePath: null, isLeafSymlink: false };
}

function resolveWithoutRoot(targetPath, allowLeafSymlink) {
  const absTarget = resolve(targetPath);
  const parsed = parsePath(absTarget);
  const tail = absTarget.slice(parsed.root.length);
  const parts = tail.split(sep).filter(Boolean);
  const harnessIdx = parts.lastIndexOf('.harness');
  if (harnessIdx >= 0) {
    return resolveUnrootedHarnessPath(absTarget, parts, harnessIdx, allowLeafSymlink);
  }
  return resolveUnrootedDirectPath(absTarget, allowLeafSymlink);
}

/**
 * Valida contenção e ausência de symlinks em todos os segmentos existentes relativos a `repositoryRoot`.
 * Quando `repositoryRoot` é omitido (chamadores legados), percorre desde o pai de `.harness` até a folha
 * se o caminho contiver `.harness`; caso contrário valida pai imediato e folha.
 * @param {string} targetPath
 * @param {string | null | undefined} [repositoryRoot]
 * @param {{ allowLeafSymlink?: boolean | undefined }} [options]
 */
export function resolveSafePathInRoot(targetPath, repositoryRoot = undefined, { allowLeafSymlink = false } = {}) {
  if (!isNonEmptySafeString(targetPath)) {
    return failResolution('invalid_path');
  }
  if (repositoryRoot !== undefined && repositoryRoot !== null) {
    return resolveWithExplicitRoot(targetPath, repositoryRoot, allowLeafSymlink);
  }
  return resolveWithoutRoot(targetPath, allowLeafSymlink);
}

function isValidMaxBytes(maxBytes) {
  return typeof maxBytes === 'number' && Number.isInteger(maxBytes) && maxBytes > 0;
}

function readFdBounded(fd, maxBytes) {
  const chunkSize = Math.min(65_536, maxBytes + 1);
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(chunkSize);
  while (total <= maxBytes) {
    const toRead = Math.min(chunkSize, maxBytes + 1 - total);
    const bytesRead = readSync(fd, scratch, 0, toRead, null);
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    total += bytesRead;
  }
  if (total > maxBytes) {
    return { status: /** @type {const} */ ('TOO_LARGE'), bytes: null };
  }
  const bytes = chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks, total);
  return { status: /** @type {const} */ ('OK'), bytes };
}

/**
 * Leitura síncrona anti-TOCTOU com teto de bytes via `openSync(O_NOFOLLOW)` + `fstatSync(fd)` + leitura em blocos.
 * @param {string} filePath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number | undefined }} [options]
 * @returns {{ status: 'OK' | 'MISSING' | 'UNSAFE_PATH' | 'TOO_LARGE', bytes: Buffer | null }}
 */
export function readSafeFileBytes(filePath, {
  repositoryRoot = undefined,
  maxBytes = defaultMaxSafeReadBytes,
} = {}) {
  if (!isValidMaxBytes(maxBytes)) {
    return { status: 'UNSAFE_PATH', bytes: null };
  }
  const resolved = resolveSafePathInRoot(filePath, repositoryRoot);
  if (!resolved.ok || !resolved.canonicalPath) {
    return { status: 'UNSAFE_PATH', bytes: null };
  }

  let fd = -1;
  try {
    fd = openSync(resolved.canonicalPath, openReadFlags);
  } catch (error) {
    const code = getErrorCode(error);
    return { status: code === 'ENOENT' ? 'MISSING' : 'UNSAFE_PATH', bytes: null };
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { status: 'UNSAFE_PATH', bytes: null };
    }
    if (st.size > maxBytes) {
      return { status: 'TOO_LARGE', bytes: null };
    }
    return readFdBounded(fd, maxBytes);
  } catch {
    return { status: 'UNSAFE_PATH', bytes: null };
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {string} filePath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number | undefined }} [options]
 * UTF-8 estrito: bytes inválidos são INVALID_UTF8, nunca texto com U+FFFD
 * (reescrever a partir dele corromperia o arquivo original).
 * @returns {{ status: 'OK' | 'MISSING' | 'UNSAFE_PATH' | 'TOO_LARGE' | 'INVALID_UTF8', text: string | null }}
 */
export function readSafeUtf8Text(filePath, options = {}) {
  const res = readSafeFileBytes(filePath, options);
  if (res.status !== 'OK' || res.bytes === null) {
    return { status: res.status, text: null };
  }
  try {
    return { status: 'OK', text: new TextDecoder('utf-8', { fatal: true }).decode(res.bytes) };
  } catch {
    return { status: 'INVALID_UTF8', text: null };
  }
}

/**
 * @param {string} filePath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number | undefined }} [options]
 * @returns {{ status: 'OK' | 'MISSING' | 'UNSAFE_PATH' | 'TOO_LARGE' | 'INVALID_UTF8' | 'INVALID_JSON', value: any }}
 */
export function readSafeJson(filePath, options = {}) {
  const res = readSafeUtf8Text(filePath, options);
  if (res.status !== 'OK' || res.text === null) {
    return { status: res.status, value: null };
  }
  try {
    return { status: 'OK', value: JSON.parse(res.text) };
  } catch {
    return { status: 'INVALID_JSON', value: null };
  }
}

function assertWritablePath(targetPath, repositoryRoot) {
  const checked = resolveSafePathInRoot(targetPath, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) {
    throw new Error(`unsafe_write_path:${checked.reason ?? 'invalid_path'}`);
  }
  if (checked.relativePath === '') {
    throw new Error('unsafe_write_path:root_target');
  }
  const existing = tryLstat(checked.canonicalPath);
  if (existing.stat && existing.stat.isDirectory()) {
    throw new Error('unsafe_write_path:target_is_directory');
  }
  return checked.canonicalPath;
}

function rethrowAtomicWriteError(error, unsafeError) {
  if (unsafeError && error instanceof Error && error.message.startsWith('unsafe_write_path:')) {
    throw new Error(unsafeError);
  }
  throw error;
}

/**
 * Escrita atômica segura com validação anti-symlink antes do mkdir, após o mkdir e antes do rename.
 * @param {string} targetPath
 * @param {string} content
 * @param {{ repositoryRoot?: string | null | undefined, unsafeError?: string | undefined }} [options]
 */
export async function writeFileAtomicSafe(targetPath, content, { repositoryRoot = undefined, unsafeError = undefined } = {}) {
  try {
    const prePath = assertWritablePath(targetPath, repositoryRoot);
    await mkdir(dirname(prePath), { recursive: true });
    const postPath = assertWritablePath(targetPath, repositoryRoot);
    const stagingDirectory = await mkdtemp(resolve(dirname(postPath), '.aegis-write-'));
    const stagedPath = resolve(stagingDirectory, basename(postPath));
    try {
      await writeFile(stagedPath, content, { encoding: 'utf8', flush: true });
      const finalPath = assertWritablePath(targetPath, repositoryRoot);
      await rename(stagedPath, finalPath);
    } finally {
      await rm(stagingDirectory, { recursive: true, force: true });
    }
  } catch (error) {
    rethrowAtomicWriteError(error, unsafeError);
  }
}

/**
 * Variante síncrona de `writeFileAtomicSafe` com validação anti-symlink antes do mkdir, após o mkdir e antes do rename.
 * @param {string} targetPath
 * @param {string | Buffer} content
 * @param {{ repositoryRoot?: string | null | undefined, unsafeError?: string | undefined }} [options]
 */
export function writeFileAtomicSafeSync(targetPath, content, { repositoryRoot = undefined, unsafeError = undefined } = {}) {
  try {
    const prePath = assertWritablePath(targetPath, repositoryRoot);
    mkdirSync(dirname(prePath), { recursive: true });
    const postPath = assertWritablePath(targetPath, repositoryRoot);
    const stagingDirectory = mkdtempSync(resolve(dirname(postPath), '.aegis-write-'));
    const stagedPath = resolve(stagingDirectory, basename(postPath));
    try {
      writeFileSync(stagedPath, content, { encoding: 'utf8', flush: true });
      const finalPath = assertWritablePath(targetPath, repositoryRoot);
      renameSync(stagedPath, finalPath);
    } finally {
      rmSync(stagingDirectory, { recursive: true, force: true });
    }
  } catch (error) {
    rethrowAtomicWriteError(error, unsafeError);
  }
}

function handleUnsafeRemove(reason, throwOnUnsafe) {
  if (throwOnUnsafe) {
    throw new Error(`unsafe_remove_path:${reason}`);
  }
  return { status: /** @type {const} */ ('UNSAFE_PATH'), removed: false };
}

function checkRemovableTarget(canonicalPath, recursive) {
  const { stat, code } = tryLstat(canonicalPath);
  if (!stat) {
    return code === 'ENOENT' ? { state: 'MISSING', reason: null } : { state: 'UNSAFE', reason: 'stat_error' };
  }
  if (stat.isSymbolicLink()) return { state: 'UNSAFE', reason: 'symlink_leaf' };
  if (!recursive && stat.isDirectory()) return { state: 'UNSAFE', reason: 'target_is_directory' };
  return { state: 'OK', reason: null };
}

/**
 * Remove arquivo ou diretório verificando que nenhum segmento ancestral nem a folha é symlink.
 * @param {string} targetPath
 * @param {{
 *   repositoryRoot?: string | null | undefined,
 *   recursive?: boolean | undefined,
 *   throwOnUnsafe?: boolean | undefined,
 * }} [options]
 * @returns {{ status: 'OK' | 'MISSING' | 'UNSAFE_PATH', removed: boolean }}
 */
export function removeSafePath(targetPath, {
  repositoryRoot = undefined,
  recursive = false,
  throwOnUnsafe = false,
} = {}) {
  const resolved = resolveSafePathInRoot(targetPath, repositoryRoot);
  if (!resolved.ok || !resolved.canonicalPath) {
    return handleUnsafeRemove(resolved.reason ?? 'invalid_path', throwOnUnsafe);
  }
  if (resolved.relativePath === '') {
    return handleUnsafeRemove('root_target', throwOnUnsafe);
  }
  const targetCheck = checkRemovableTarget(resolved.canonicalPath, recursive);
  if (targetCheck.state === 'MISSING') {
    return { status: 'MISSING', removed: false };
  }
  if (targetCheck.state !== 'OK') {
    return handleUnsafeRemove(targetCheck.reason ?? 'stat_error', throwOnUnsafe);
  }
  rmSync(resolved.canonicalPath, { recursive, force: true });
  return { status: 'OK', removed: true };
}

function snapshotPreviousFile(targetPath, repositoryRoot, maxPreviousBytes) {
  assertWritablePath(targetPath, repositoryRoot);
  const read = readSafeFileBytes(targetPath, { repositoryRoot, maxBytes: maxPreviousBytes });
  if (read.status === 'MISSING') return null;
  if (read.status !== 'OK' || read.bytes === null) {
    throw new Error(`unsafe_write_path:previous_unreadable:${read.status.toLowerCase()}`);
  }
  return read.bytes;
}

function rollbackOrderedWrites(written, repositoryRoot) {
  const errors = [];
  for (const entry of [...written].reverse()) {
    try {
      if (entry.previous === null) {
        removeSafePath(entry.path, { repositoryRoot, throwOnUnsafe: true });
      } else {
        writeFileAtomicSafeSync(entry.path, entry.previous, { repositoryRoot });
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return errors;
}

/**
 * Escrita ordenada de um conjunto: snapshot prévio de todos os alvos (preflight
 * anti-symlink/diretório), escrita sequencial na ordem dada e rollback dos já
 * escritos (restaurar bytes anteriores ou remover os criados) em qualquer
 * falha. O último item funciona como marcador de commit do conjunto.
 * @param {{ path: string, content: string | Buffer | null }[]} entries
 * @param {{ repositoryRoot?: string | null | undefined, maxPreviousBytes?: number | undefined }} [options]
 */
export function writeFilesOrderedSafeSync(entries, {
  repositoryRoot = undefined,
  maxPreviousBytes = defaultMaxSkeletonReadBytes,
} = {}) {
  const seen = new Set();
  const planned = entries.map((entry) => {
    const canonical = assertWritablePath(entry.path, repositoryRoot);
    if (seen.has(canonical)) throw new Error(`unsafe_write_path:duplicate_target:${entry.path}`);
    seen.add(canonical);
    return { ...entry, previous: snapshotPreviousFile(entry.path, repositoryRoot, maxPreviousBytes) };
  });
  const written = [];
  try {
    for (const entry of planned) {
      if (entry.content === null) removeSafePath(entry.path, { repositoryRoot, throwOnUnsafe: true });
      else writeFileAtomicSafeSync(entry.path, entry.content, { repositoryRoot });
      written.push(entry);
    }
  } catch (error) {
    const rollbackErrors = rollbackOrderedWrites(written, repositoryRoot);
    if (rollbackErrors.length > 0 && error instanceof Error) {
      error.message = `${error.message} (rollback incompleto: ${rollbackErrors.join('; ')})`;
    }
    throw error;
  }
}
