import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, resolve } from 'node:path';
import process from 'node:process';

const shimJsPattern = /(?:\$basedir|%dp0%|%~dp0)[/\\]([^"'`\r\n]+?\.js)/iu;

function readHead(filePath, bytes = 4096) {
  try {
    return readFileSync(filePath).subarray(0, bytes);
  } catch {
    return null;
  }
}

function isNativeExecutable(head) {
  if (!head || head.length < 2) return false;
  if (head[0] === 0x4d && head[1] === 0x5a) return true;
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) return true;
  return head[0] === 0xfe && head[1] === 0xed && head[2] === 0xfa;
}

function nodeShebangScript(filePath, head) {
  if (!head) return false;
  const firstLine = head.toString('utf8').split(/\r?\n/u, 1)[0] ?? '';
  return firstLine.startsWith('#!') && /\bnode(?:\.exe)?\b/iu.test(firstLine);
}

function jsFromShim(filePath, head) {
  if (!head) return null;
  const text = head.toString('utf8');
  const match = text.match(shimJsPattern);
  if (!match?.[1]) return null;
  const candidate = resolve(dirname(filePath), match[1].replaceAll('\\', '/'));
  return existsSync(candidate) ? candidate : null;
}

function siblingCmdShim(filePath) {
  if (process.platform !== 'win32') return null;
  const cmdPath = `${filePath}.cmd`;
  return existsSync(cmdPath) ? cmdPath : null;
}

function unwrapRunnable(filePath) {
  const head = readHead(filePath);
  if (!head) return null;
  if (isNativeExecutable(head)) return { command: filePath, prefixArgs: [] };
  if (nodeShebangScript(filePath, head) || filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')) {
    return { command: process.execPath, prefixArgs: [filePath] };
  }
  const shimJs = jsFromShim(filePath, head);
  if (shimJs) return { command: process.execPath, prefixArgs: [shimJs] };
  if (process.platform !== 'win32' && head.toString('utf8').startsWith('#!')) {
    return { command: filePath, prefixArgs: [] };
  }
  return null;
}

function pathCandidates(command) {
  if (process.platform !== 'win32') return [command];
  const lower = command.toLowerCase();
  if (lower.endsWith('.exe') || lower.endsWith('.com') || lower.endsWith('.js') || lower.endsWith('.mjs')) return [command];
  return [`${command}.exe`, `${command}.com`, command];
}

function findOnPath(command, pathEnv) {
  for (const dir of String(pathEnv ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const name of pathCandidates(command)) {
      const candidate = resolve(dir, name);
      if (existsSync(candidate) && unwrapRunnable(candidate)) return candidate;
    }
  }
  return null;
}

function resolveCommandFile(command, cwd, pathEnv) {
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    const abs = resolve(cwd, command);
    if (existsSync(abs)) return abs;
    const cmdShim = siblingCmdShim(abs);
    return cmdShim ?? abs;
  }
  return findOnPath(command, pathEnv) ?? command;
}

/**
 * Resolve um comando para spawn sem shell: shim npm vira o .js via node,
 * shebang node vira `process.execPath`, e no Windows `.cmd` não é executado.
 * @param {string} command
 * @param {string[]} [args]
 * @param {{ cwd?: string, pathEnv?: string }} [options]
 * @returns {{ command: string, args: string[] }}
 */
export function resolveSpawnInvocation(command, args = [], options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const pathEnv = options.pathEnv ?? process.env['PATH'] ?? '';
  const filePath = resolveCommandFile(command, cwd, pathEnv);
  const unwrapped = existsSync(filePath) ? unwrapRunnable(filePath) : null;
  if (!unwrapped) return { command: filePath, args: [...args] };
  return { command: unwrapped.command, args: [...unwrapped.prefixArgs, ...args] };
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {import('node:child_process').ExecFileSyncOptions} [options]
 * @returns {string}
 */
export function execFileSyncResolved(command, args, options = {}) {
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const pathEnv = typeof env['PATH'] === 'string' ? env['PATH'] : (process.env['PATH'] ?? '');
  const invocation = resolveSpawnInvocation(command, args, {
    cwd: typeof options.cwd === 'string' ? options.cwd : process.cwd(),
    pathEnv,
  });
  return execFileSync(invocation.command, invocation.args, { ...options, encoding: 'utf8' });
}
