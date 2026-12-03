import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import process from 'node:process';
import { evaluateGuardPath } from '../scripts/lib/path_guard.mjs';
import { isInsideProductRoots, normalizeRepoRelativePath, resolveRuntimePaths, resolveSourceRoots } from '../scripts/lib/workspace_observer.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const paths = resolveRuntimePaths(repoRoot);
const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function handlePreToolUse(p) {
  const toolName = p?.toolCall?.name;
  const a = p?.toolCall?.args;
  if (toolName === 'run_command' || (typeof a?.CommandLine === 'string' && !a?.Path && !a?.TargetFile)) {
    const cmd = String(a?.CommandLine ?? a?.command ?? '');
    const callsVerify = /(?:^|[;&|(\s])(?:bash\s+|node\s+)?(?:\S*\/)?(?:aegis|aegis_cli\.mjs)\s+(?:--)?verify-contract\b/u.test(cmd);
    if (callsVerify && !/--dry-run\b/u.test(cmd)) {
      return emit({ decision: 'deny', reason: '[AEGIS][GUARD] Aprovação humana obrigatória: a IA só pode rodar ./aegis verify-contract --dry-run; peça ao humano para selar no terminal.' });
    }
    if (/contract-verified\.json/u.test(cmd) && /(?:>|>>|\btee\b|\bcp\b|\bmv\b|\bwriteFile|\bopen\s*\()/iu.test(cmd)) {
      return emit({ decision: 'deny', reason: '[AEGIS][GUARD] Proibido gravar .harness/runtime/contract-verified.json via shell; apenas o humano grava o selo via ./aegis verify-contract.' });
    }
    return emit({ decision: 'allow' });
  }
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

function hasPlainTextMultipleChoice(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim() || !existsSync(transcriptPath)) return false;
  try {
    const rawLines = readFileSync(transcriptPath, 'utf8').trim().split('\n');
    let lastText = null;
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
      let entry;
      try { entry = JSON.parse(rawLines[i]); } catch { continue; }
      if (entry?.source === 'USER') break;
      const calls = Array.isArray(entry?.tool_calls) ? entry.tool_calls : [];
      if (calls.some((c) => c?.name === 'ask_question')) return false;
      if (lastText === null && entry?.source === 'MODEL' && calls.length === 0 && typeof entry?.content === 'string' && entry.content.trim()) {
        lastText = entry.content;
      }
    }
    if (!lastText) return false;
    const tail = lastText.replace(/```[\s\S]*?```/gu, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-12);
    let listCount = 0;
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      if (/^(?:[-*]|\d+[.)]|[A-Da-d][.)])\s+\S/u.test(tail[i])) listCount += 1;
      else break;
    }
    if (listCount < 2) return false;
    const promptLine = tail[tail.length - listCount - 1] ?? '';
    return Boolean(promptLine) && !promptLine.startsWith('#') && /\?[*_)]*$/u.test(promptLine);
  } catch {
    return false;
  }
}

function handleStop(p) {
  if (p?.continuationActive || p?.stopHookActive || Number(p?.executionNum ?? 0) > 0 || p?.terminationReason !== 'NO_TOOL_CALL') return emit({});
  if (existsSync(paths.briefMdPath) && !existsSync(paths.contractMdPath)) {
    if (hasPlainTextMultipleChoice(p?.transcriptPath)) {
      return emit({
        decision: 'continue',
        reason: '[AEGIS][UX] Você listou opções de múltipla escolha em texto plano antes do contrato. Acione a ferramenta ask_question agora.',
      });
    }
    return emit({});
  }
  if (!existsSync(paths.contractMdPath) || !existsSync(paths.contractVerifiedPath)) return emit({});
  try {
    execFileSync(process.execPath, [resolve(repoRoot, 'scripts/aegis_cli.mjs'), 'check', '--json'], {
      cwd: repoRoot,
      env: { ...process.env, AEGIS_ROOT: repoRoot },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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
