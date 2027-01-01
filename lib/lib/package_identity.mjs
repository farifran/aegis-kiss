// Identidade do pacote (auditoria de instalação 2026-12-31): tarball com
// nome fixo por versão era indistinguível entre builds. --version mostra
// versão + commit; o pack local nomeia o arquivo com o commit e gera
// checksum .sha256 ao lado. Sem publicar nada no npm.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{7,64}$/iu;

export function shortCommit(commit) {
  const text = typeof commit === 'string' ? commit.trim().toLowerCase() : '';
  return SHA_RE.test(text) ? text.slice(0, 7) : null;
}

/** @param {{ name?: string, version?: string, commit?: string | null, dirty?: boolean }} [identity] */
export function formatVersion({ name = '@farifran/aegis', version = '0.0.0', commit = null, dirty = false } = {}) {
  const short = shortCommit(commit);
  return `${name} ${version}${short ? ` (commit ${short}${dirty ? ', dirty' : ''})` : ' (commit desconhecido)'}`;
}

/** @param {{ name?: string, version?: string, commit?: string | null, dirty?: boolean }} [identity] */
export function tarballName({ name = '@farifran/aegis', version = '0.0.0', commit = null, dirty = false } = {}) {
  const base = name.replace(/^@/u, '').replace('/', '-');
  const short = shortCommit(commit) ?? 'sem-commit';
  return `${base}-${version}-${short}${dirty ? '-dirty' : ''}.tgz`;
}

export function checksumLine(sha256Hex, filename) {
  return `${String(sha256Hex).toLowerCase()}  ${filename}\n`;
}

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

// Commit do build: gitHead que o npm grava no package.json do tarball, ou
// .git/HEAD do repo de desenvolvimento. Instalado sem nenhum dos dois =
// desconhecido explícito, nunca inventado.
function gitDirOf(packageRoot) {
  // .git pode ser diretório ou arquivo "gitdir: <path>" (worktree).
  const dotGitPath = resolve(packageRoot, '.git');
  try {
    const dotGit = readFileSync(dotGitPath, 'utf8').trim();
    if (dotGit.startsWith('gitdir:')) return resolve(packageRoot, dotGit.slice(7).trim());
  } catch { /* diretório: readFileSync falha, caminho segue válido */ }
  return dotGitPath;
}

function commitFromGitDir(gitDir) {
  const head = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim();
  if (SHA_RE.test(head)) return head;
  if (!head.startsWith('ref: ')) return null;
  const ref = head.slice(5).trim();
  const refPath = resolve(gitDir, ref);
  if (existsSync(refPath)) return readFileSync(refPath, 'utf8').trim();
  // Worktree guarda refs no git-dir comum (commondir).
  const common = readFileSync(resolve(gitDir, 'commondir'), 'utf8').trim();
  const commonRef = resolve(gitDir, common, ref);
  if (existsSync(commonRef)) return readFileSync(commonRef, 'utf8').trim();
  const packed = readFileSync(resolve(gitDir, common, 'packed-refs'), 'utf8');
  const line = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
  return line ? line.split(' ')[0] : null;
}

export function resolvePackageIdentity(packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')) {
  const pkg = readJsonSafe(resolve(packageRoot, 'package.json')) ?? {};
  // build_info.json é carimbado pelo pack:local dentro do tarball (npm pack
  // não grava gitHead). No repo dev ele é null e vale o .git + dirty real.
  const buildInfo = readJsonSafe(resolve(packageRoot, 'lib/lib/build_info.json')) ?? {};
  let commit = typeof buildInfo.commit === 'string' ? buildInfo.commit : null;
  let dirty = buildInfo.dirty === true;
  if (!commit) {
    try {
      commit = commitFromGitDir(gitDirOf(packageRoot));
      dirty = execFileSync('git', ['status', '--porcelain'], { cwd: packageRoot, encoding: 'utf8', timeout: 5000 }).trim().length > 0;
    } catch { /* sem .git: identidade parcial declarada */ }
  }
  return {
    name: typeof pkg.name === 'string' ? pkg.name : '@farifran/aegis',
    version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
    commit: shortCommit(commit) ? commit.trim().toLowerCase() : null,
    dirty,
  };
}
