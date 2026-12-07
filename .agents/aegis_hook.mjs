import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import process from 'node:process';
import { isContractReviewedForCycle } from '../lib/lib/contract_reviewer.mjs';
import { readSafeContractText } from '../lib/lib/contract_verifier.mjs';
import { evaluateGuardPath } from '../lib/lib/path_guard.mjs';
import { hasFreshCheckPassStamp } from '../lib/lib/product_checker.mjs';
import { isInsideProductRoots, loadProjectConfig, normalizeRepoRelativePath, resolveRuntimePaths, resolveSourceRoots } from '../lib/lib/workspace_observer.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const paths = resolveRuntimePaths(repoRoot);
const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function formatDenyReason(code, reason, fixHint) {
  return `[AEGIS][GUARD] [${code}] ${reason}${fixHint ? ` | Ação: ${fixHint}` : ''}`;
}

function handlePreToolUse(p) {
  const toolName = p?.toolCall?.name;
  const a = p?.toolCall?.args;
  if (toolName === 'run_command' || (typeof a?.CommandLine === 'string' && !a?.Path && !a?.TargetFile)) {
    const cmd = String(a?.CommandLine ?? a?.command ?? '');
    const callsVerify = /(?:^|[;&|(\s])(?:bash\s+|node\s+)?(?:\S*\/)?(?:aegis|aegis_cli\.mjs)\s+(?:--)?verify-contract\b/u.test(cmd);
    if (callsVerify && !/--dry-run\b/u.test(cmd)) {
      const code = 'HUMAN_SEAL_REQUIRED';
      const fixHint = 'Rode ./aegis verify-contract --dry-run e peça ao humano para selar no terminal com ./aegis verify-contract.';
      return emit({
        decision: 'deny',
        code,
        fixHint,
        reason: formatDenyReason(code, 'Aprovação humana obrigatória: a IA só pode rodar ./aegis verify-contract --dry-run; peça ao humano para selar no terminal.', fixHint),
      });
    }
    if (/(?:contract-verified|last-check)\.json/u.test(cmd) && /(?:>|>>|\btee\b|\bcp\b|\bmv\b|\bwriteFile|\bopen\s*\()/iu.test(cmd)) {
      const code = 'STAMP_WRITE_FORBIDDEN';
      const fixHint = 'Nunca grave selos em .harness/runtime/*.json; use o fluxo ./aegis verify-contract (humano) e ./aegis check.';
      return emit({
        decision: 'deny',
        code,
        fixHint,
        reason: formatDenyReason(code, 'Proibido gravar selos de verificação em .harness/runtime/ via shell; apenas o harness grava contract-verified.json e last-check.json.', fixHint),
      });
    }
    return emit({ decision: 'allow' });
  }
  const target = a?.Path ?? a?.TargetFile ?? a?.path ?? a?.targetFile;
  if (typeof target !== 'string' || !target.trim()) {
    const code = 'MISSING_TARGET_PATH';
    const fixHint = 'Informe o caminho alvo (Path/TargetFile) ao invocar a ferramenta de edição.';
    return emit({
      decision: 'deny',
      code,
      fixHint,
      reason: formatDenyReason(code, 'Aegis guard-path (fail-closed): caminho alvo ausente.', fixHint),
    });
  }
  const artDir = typeof p?.artifactDirectoryPath === 'string' && p.artifactDirectoryPath.trim() ? resolve(p.artifactDirectoryPath) : null;
  if (artDir && resolve(target).startsWith(`${artDir}${sep}`)) return emit({ decision: 'allow' });
  const rel = normalizeRepoRelativePath(repoRoot, target);
  const roots = resolveSourceRoots(repoRoot);
  if (rel && !isInsideProductRoots(rel, roots) && !existsSync(paths.contractMdPath)) return emit({ decision: 'allow' });
  const d = evaluateGuardPath({ repositoryRoot: repoRoot, targetPath: target, contractPath: paths.contractMdPath, contractVerifiedPath: paths.contractVerifiedPath, sourceRoots: roots });
  if (d.allowed) return emit({ decision: 'allow' });
  const code = d.code ?? 'GUARD_PATH_DENIED';
  const fixHint = d.fixHint ?? null;
  return emit({ decision: 'deny', code, fixHint, reason: formatDenyReason(code, d.reason, fixHint) });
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
      const code = 'USE_ASK_QUESTION';
      const fixHint = 'Acione a ferramenta ask_question com as opções em vez de listá-las em texto plano.';
      return emit({
        decision: 'continue',
        code,
        fixHint,
        reason: `[AEGIS][UX] [${code}] Você listou opções de múltipla escolha em texto plano antes do contrato. Acione a ferramenta ask_question agora. | Ação: ${fixHint}`,
      });
    }
    return emit({});
  }
  if (!existsSync(paths.contractMdPath)) return emit({});
  if (!existsSync(paths.contractVerifiedPath)) {
    const reviewCfg = loadProjectConfig(repoRoot).contractReview;
    const contractRead = readSafeContractText(paths.contractMdPath);
    const hasKey = Boolean(reviewCfg?.enabled && process.env?.[reviewCfg.apiKeyEnv]?.trim());
    if (hasKey && contractRead.status === 'OK' && !isContractReviewedForCycle(paths.contractReviewedPath, paths.briefMetaPath)) {
      try {
        const raw = execFileSync(process.execPath, [resolve(repoRoot, 'lib/aegis_cli.mjs'), 'review-contract', '--json'], {
          cwd: repoRoot,
          env: { ...process.env, AEGIS_ROOT: repoRoot },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const parsed = JSON.parse(raw || '{}');
        if (parsed?.ok && !parsed.cached && Number(parsed.findingsCount ?? 0) > 0) {
          const highlights = (parsed.roles ?? [])
            .filter((r) => r.ok && (r.findings ?? []).length > 0)
            .map((r) => `${r.title}: ${r.findings.slice(0, 2).join(' | ')}`)
            .join('; ');
          const code = 'CONTRACT_REVIEW_FINDINGS';
          const fixHint = 'Reconcilie os achados no .harness/runtime/contract.md e revalide com ./aegis verify-contract --dry-run antes de pedir o selo humano.';
          return emit({
            decision: 'continue',
            code,
            fixHint,
            reason: `[AEGIS][REVIEW] [${code}] (${parsed.model}, ${parsed.findingsCount} achado(s)) — ${highlights} | Ação: ${fixHint}`,
          });
        }
      } catch {
        // Fail-open na revisão consultiva para nunca travar o encerramento pré-selo
      }
    }
    return emit({});
  }
  if (hasFreshCheckPassStamp({
    repositoryRoot: repoRoot,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    stampPath: paths.lastCheckPath,
  })) {
    return emit({});
  }
  try {
    execFileSync(process.execPath, [resolve(repoRoot, 'lib/aegis_cli.mjs'), 'check', '--json'], {
      cwd: repoRoot,
      env: { ...process.env, AEGIS_ROOT: repoRoot },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return emit({});
  } catch (err) {
    let reason = String(err?.stderr || err?.message || 'Falha em ./aegis check').trim();
    let code = 'CHECK_FAILED';
    let codes = [];
    let fixHint = 'Rode ./aegis check, corrija as falhas reportadas e tente concluir novamente.';
    try {
      const failedSteps = (JSON.parse(String(err?.stdout || '')).results ?? []).filter((r) => !r.ok);
      if (failedSteps.length > 0) {
        codes = [...new Set(failedSteps.map((r) => r.code).filter(Boolean))];
        code = codes[0] ?? 'CHECK_FAILED';
        fixHint = failedSteps.map((r) => r.fixHint).find(Boolean) ?? fixHint;
        const summaryText = failedSteps
          .map((r) => `${r.name}: ${r.summary}${(r.details ?? []).length ? ` (${r.details.slice(0, 3).join(' | ')})` : ''}`)
          .join('; ');
        reason = `[AEGIS][CHECK] FAIL [${code}] — ${summaryText} | Ação: ${fixHint}`;
      }
    } catch { /* fallback */ }
    return emit({ decision: 'continue', code, ...(codes.length > 0 ? { codes } : {}), fixHint, reason });
  }
}

let payload;
try { payload = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch {
  const code = 'INVALID_HOOK_JSON';
  const fixHint = 'Envie um objeto JSON válido no stdin do hook.';
  emit({ decision: 'deny', code, fixHint, reason: `Aegis hook (fail-closed) [${code}]: JSON inválido no stdin. | Ação: ${fixHint}` });
  process.exit(0);
}
if (payload?.hookEventName === 'PreToolUse') handlePreToolUse(payload);
else if (payload?.hookEventName === 'Stop') handleStop(payload);
else emit({});
