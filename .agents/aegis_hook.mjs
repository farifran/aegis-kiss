import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, resolve, sep } from 'node:path';
import process from 'node:process';
import { evaluateGuardPath } from '../scripts/lib/path_guard.mjs';
import { isInsideProductRoots, normalizeRepoRelativePath, resolveRuntimePaths, resolveSourceRoots } from '../scripts/lib/workspace_observer.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const paths = resolveRuntimePaths(repoRoot);
const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function buildCheckRuntime() {
  const env = { ...process.env, AEGIS_ROOT: repoRoot };
  let nodeBin = process.execPath;
  let major = Number.parseInt(process.versions.node, 10);
  if (major < 22) {
    const bin = process.platform === 'win32' ? 'node.exe' : 'node';
    const dirs = (env.PATH || '').split(delimiter).filter(Boolean);
    const curDir = dirname(process.execPath);
    const alt = dirs.find((d) => d !== curDir && existsSync(resolve(d, bin)));
    if (alt) {
      nodeBin = resolve(alt, bin);
      env.PATH = [alt, ...dirs.filter((d) => d !== alt && d !== curDir)].join(delimiter);
      try { major = Number.parseInt(execFileSync(nodeBin, ['-p', 'process.versions.node'], { encoding: 'utf8' }), 10); } catch { /* keep */ }
    }
  }
  if (major >= 25 && !(env.NODE_OPTIONS || '').includes('webstorage')) {
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : ''}--no-experimental-webstorage`;
  }
  return { nodeBin, env };
}

function handlePreToolUse(p) {
  const a = p?.toolCall?.args;
  const target = a?.Path ?? a?.TargetFile ?? a?.path ?? a?.targetFile;
  if (typeof target !== 'string' || !target.trim()) return emit({ decision: 'deny', reason: 'Aegis guard-path (fail-closed): caminho alvo ausente.' });
  const artDir = typeof p?.artifactDirectoryPath === 'string' && p.artifactDirectoryPath.trim() ? resolve(p.artifactDirectoryPath) : null;
  if (artDir && resolve(target).startsWith(`${artDir}${sep}`)) return emit({ decision: 'allow' });
  const rel = normalizeRepoRelativePath(repoRoot, target);
  const roots = resolveSourceRoots(repoRoot);
  if (rel && !isInsideProductRoots(rel, roots) && !existsSync(paths.contractMdPath)) return emit({ decision: 'allow' });
  const d = evaluateGuardPath({ repositoryRoot: repoRoot, targetPath: target, contractPath: paths.contractMdPath, contractVerifiedPath: paths.contractVerifiedPath, sourceRoots: roots });
  return emit(d.allowed ? { decision: 'allow' } : { decision: 'deny', reason: `[AEGIS][GUARD] ${d.reason}` });
}

function handleStop(p) {
  if (p?.continuationActive || p?.stopHookActive || Number(p?.executionNum ?? 0) > 1 || p?.terminationReason !== 'NO_TOOL_CALL') return emit({});
  if (!existsSync(paths.contractMdPath) || !existsSync(paths.contractVerifiedPath)) return emit({});
  const { nodeBin, env } = buildCheckRuntime();
  try {
    execFileSync(nodeBin, [resolve(repoRoot, 'scripts/aegis_cli.mjs'), 'check', '--json'], { cwd: repoRoot, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return emit({});
  } catch (err) {
    let reason = String(err?.stderr || err?.message || 'Falha em ./aegis check').trim();
    try {
      const failed = (JSON.parse(String(err?.stdout || '')).results ?? []).filter((r) => !r.ok)
        .map((r) => `${r.name}: ${r.summary}${(r.details ?? []).length ? ` (${r.details.slice(0, 3).join(' | ')})` : ''}`);
      if (failed.length) reason = `[AEGIS][CHECK] FAIL — ${failed.join('; ')}`;
    } catch { /* fallback */ }
    return emit({ decision: 'continue', reason });
  }
}

let payload;
try { payload = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { emit({ decision: 'deny', reason: 'Aegis hook (fail-closed): JSON inválido no stdin.' }); process.exit(0); }
if (payload?.hookEventName === 'PreToolUse') handlePreToolUse(payload);
else if (payload?.hookEventName === 'Stop') handleStop(payload);
else emit({});
