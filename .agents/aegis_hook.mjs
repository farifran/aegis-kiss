import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import process from 'node:process';
import { injectBrief } from '../lib/lib/brief_injection.mjs';
import { aegisCommand } from '../lib/lib/command_name.mjs';
import { extractContractRisk, readSafeContractText } from '../lib/lib/contract_verifier.mjs';
import {
  buildPreCompactContext,
  detectHookDialect,
  evaluatePreSealReviewGate,
  extractHookPromptText,
  extractHookToolInfo,
  formatContextResponse,
  formatPreToolUseResponse,
  formatStopResponse,
  isReadOnlyHookTool,
  normalizeHookEventName,
  resolveHookRepoRoot,
  shouldSkipStopHook,
  stopCheckMaxBufferBytes,
  stopCheckTimeoutMs,
} from '../lib/lib/hook_runtime.mjs';
import { evaluateGuardPath } from '../lib/lib/path_guard.mjs';
import { hasFreshCheckPassStamp } from '../lib/lib/product_checker.mjs';
import { buildSanitizedEnv } from '../lib/lib/subprocess_env.mjs';
import { isInsideProductRoots, normalizeRepoRelativePath, resolveRuntimePaths, resolveSourceRoots } from '../lib/lib/workspace_observer.mjs';

const packageRoot = resolve(import.meta.dirname, '..');
const cliPath = resolve(packageRoot, 'lib/aegis_cli.mjs');
const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function formatDenyReason(code, reason, fixHint) {
  return `[AEGIS][GUARD] [${code}] ${reason}${fixHint ? ` | Ação: ${fixHint}` : ''}`;
}

function evaluateShellTool(command) {
  const cmd = String(command ?? '');
  const callsVerify = /(?:^|[;&|(\s])(?:bash\s+|node\s+)?(?:\S*\/)?(?:aegis|aegis_cli\.mjs)\s+(?:--)?verify-contract\b/u.test(cmd);
  if (callsVerify && !/--dry-run\b/u.test(cmd)) {
    const fixHint = `Rode ${aegisCommand} verify-contract --dry-run e peça ao humano para selar no terminal com ${aegisCommand} verify-contract.`;
    return formatDenyReason(
      'HUMAN_SEAL_REQUIRED',
      `Aprovação humana obrigatória: a IA só pode rodar ${aegisCommand} verify-contract --dry-run; peça ao humano para selar no terminal.`,
      fixHint,
    );
  }
  if (/(?:contract-verified|last-check)\.json/u.test(cmd) && /(?:>|>>|\btee\b|\bcp\b|\bmv\b|\bwriteFile|\bopen\s*\()/iu.test(cmd)) {
    const fixHint = `Nunca grave selos em .harness/runtime/*.json; use o fluxo ${aegisCommand} verify-contract (humano) e ${aegisCommand} check.`;
    return formatDenyReason(
      'STAMP_WRITE_FORBIDDEN',
      'Proibido gravar selos de verificação em .harness/runtime/ via shell; apenas o harness grava contract-verified.json e last-check.json.',
      fixHint,
    );
  }
  return null;
}

function isInsideArtifactDir(p, targetPath) {
  const raw = p?.artifactDirectoryPath;
  if (typeof raw !== 'string' || !raw.trim()) return false;
  return resolve(targetPath).startsWith(`${resolve(raw)}${sep}`);
}

function handlePreToolUse(p, ctx) {
  const { toolName, command, targetPath, isShellTool } = extractHookToolInfo(p);
  if (isShellTool) {
    const denyReason = evaluateShellTool(command);
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: denyReason === null, reason: denyReason }));
  }
  if (isReadOnlyHookTool(toolName)) {
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: true }));
  }
  if (!targetPath) {
    const reason = formatDenyReason(
      'MISSING_TARGET_PATH',
      'Aegis guard-path (fail-closed): caminho alvo ausente.',
      'Informe o caminho alvo (Path/TargetFile/file_path) ao invocar a ferramenta de edição.',
    );
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: false, reason }));
  }
  if (isInsideArtifactDir(p, targetPath)) {
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: true }));
  }
  const rel = normalizeRepoRelativePath(ctx.repoRoot, targetPath);
  const roots = resolveSourceRoots(ctx.repoRoot);
  if (rel && !isInsideProductRoots(rel, roots) && !existsSync(ctx.paths.contractMdPath)) {
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: true }));
  }
  const d = evaluateGuardPath({
    repositoryRoot: ctx.repoRoot,
    targetPath,
    contractPath: ctx.paths.contractMdPath,
    contractVerifiedPath: ctx.paths.contractVerifiedPath,
    sourceRoots: roots,
  });
  if (d.allowed) return emit(formatPreToolUseResponse(ctx.dialect, { allowed: true }));
  const reason = formatDenyReason(d.code ?? 'GUARD_PATH_DENIED', d.reason, d.fixHint ?? null);
  return emit(formatPreToolUseResponse(ctx.dialect, { allowed: false, reason }));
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

const editToolNames = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const opencodeReviewerCmdPattern = /\bopencode\b[\s\S]*--agent(?:=|\s+)['"]?reviewer\b/u;
const skipReviewPromptPattern = /(?:--skip-review|\b(?:pular|sem)\s+revis|\bskip[\s_-]?review\b|\bsem\s+reviewer\b)/iu;

function inspectTurnReviewState(transcriptPath, repoRoot, sourceRoots) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim() || !existsSync(transcriptPath)) return null;
  try {
    const rawLines = readFileSync(transcriptPath, 'utf8').trim().split('\n');
    let ranReviewer = false;
    let editedContract = false;
    let editedProduct = false;
    let skipReview = false;
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
      let entry;
      try { entry = JSON.parse(rawLines[i]); } catch { continue; }
      if (entry?.source === 'USER') {
        skipReview = skipReviewPromptPattern.test(String(entry?.content ?? ''));
        break;
      }
      const calls = Array.isArray(entry?.tool_calls) ? entry.tool_calls : [];
      for (const c of calls) {
        if (c?.name === 'run_command') {
          const cmd = String(c?.args?.CommandLine ?? c?.args?.command ?? '');
          if (opencodeReviewerCmdPattern.test(cmd)) ranReviewer = true;
        } else if (editToolNames.has(c?.name)) {
          const target = c?.args?.Path ?? c?.args?.TargetFile ?? c?.args?.path ?? c?.args?.targetFile;
          if (typeof target !== 'string' || !target.trim()) continue;
          const rel = normalizeRepoRelativePath(repoRoot, target);
          if (rel === '.harness/runtime/contract.md') editedContract = true;
          else if (rel && isInsideProductRoots(rel, sourceRoots)) editedProduct = true;
        }
      }
    }
    return { ranReviewer, editedContract, editedProduct, skipReview };
  } catch {
    return null;
  }
}

function maybeRequireOpencodeReview(p, stage, ctx) {
  // Proporcional ao risco: normal = auto-revisão; alto/ambíguo = reviewer
  // independente fail-closed (sem bypass por --skip-review nem por ausência
  // do OpenCode — outro reviewer independente satisfaz).
  const contractRead = readSafeContractText(ctx.paths.contractMdPath, { repositoryRoot: ctx.repoRoot });
  if (contractRead.status !== 'OK') return null;
  const { risk, error } = extractContractRisk(contractRead.text);
  if (risk !== 'high' && !error) return null;
  const state = inspectTurnReviewState(p?.transcriptPath, ctx.repoRoot, resolveSourceRoots(ctx.repoRoot));
  if (!state || state.ranReviewer) return null;
  if (stage === 'S4.1' && state.editedContract) {
    const fixHint = 'Siga a skill opencode-reviewer e execute a auditoria S4.1 (~/.opencode/bin/opencode run --agent reviewer --archived --auto ...) antes de pedir o selo humano.';
    return `[AEGIS][REVIEW] [OPENCODE_REVIEW_REQUIRED] Contrato de risco alto criado/editado pré-selo sem auditoria S4.1 de reviewer independente neste turno. | Ação: ${fixHint}`;
  }
  if (stage === 'S4.2' && state.editedProduct) {
    const fixHint = `Siga a skill opencode-reviewer e execute a auditoria S4.2 (~/.opencode/bin/opencode run --agent reviewer --archived --auto ...) sobre o git diff e testes (reexecute ${aegisCommand} check se ajustar algo).`;
    return `[AEGIS][REVIEW] [OPENCODE_DIFF_REVIEW_REQUIRED] Código alterado sob contrato selado de risco alto sem auditoria S4.2 de reviewer independente neste turno. | Ação: ${fixHint}`;
  }
  return null;
}

function evaluatePreSealStopReason(p, ctx) {
  const reviewGate = evaluatePreSealReviewGate({
    repositoryRoot: ctx.repoRoot,
    contractPath: ctx.paths.contractMdPath,
    reviewStampPath: ctx.paths.reviewStampPath,
  });
  if (reviewGate.ok) return null;
  const turnState = inspectTurnReviewState(p?.transcriptPath, ctx.repoRoot, resolveSourceRoots(ctx.repoRoot));
  if (turnState) {
    return maybeRequireOpencodeReview(p, 'S4.1', ctx);
  }
  const code = reviewGate.code ?? 'INDEPENDENT_REVIEW_REQUIRED';
  return `[AEGIS][REVIEW] [${code}] ${reviewGate.reason}${reviewGate.fixHint ? ` | Ação: ${reviewGate.fixHint}` : ''}`;
}

function formatFailedStepsSummary(stdout, fallbackCode, fallbackHint) {
  try {
    const parsed = JSON.parse(String(stdout || ''));
    const failedSteps = Array.isArray(parsed?.results) ? parsed.results.filter((r) => !r.ok) : [];
    if (failedSteps.length === 0) return null;
    const code = failedSteps.map((r) => r.code).find(Boolean) ?? fallbackCode;
    const fixHint = failedSteps.map((r) => r.fixHint).find(Boolean) ?? fallbackHint;
    const summaryText = failedSteps
      .map((r) => {
        const details = Array.isArray(r.details) && r.details.length > 0 ? ` (${r.details.slice(0, 3).join(' | ')})` : '';
        return `${r.name}: ${r.summary}${details}`;
      })
      .join('; ');
    return `[AEGIS][CHECK] FAIL [${code}] — ${summaryText} | Ação: ${fixHint}`;
  } catch {
    return null;
  }
}

function extractStopCheckFailureReason(err) {
  const timedOut = err?.code === 'ETIMEDOUT' || err?.killed === true;
  const code = timedOut ? 'CHECK_TIMEOUT' : 'CHECK_FAILED';
  const fixHint = `Rode ${aegisCommand} check, corrija as falhas reportadas e tente concluir novamente.`;
  const parsedReason = formatFailedStepsSummary(err?.stdout, code, fixHint);
  if (parsedReason) return parsedReason;
  const rawReason = timedOut
    ? `Timeout ao executar ${aegisCommand} check (${Math.round(stopCheckTimeoutMs / 1000)}s).`
    : String(err?.stderr || err?.message || `Falha em ${aegisCommand} check`).trim();
  return `[AEGIS][CHECK] FAIL [${code}] — ${rawReason} | Ação: ${fixHint}`;
}

function handleStop(p, ctx) {
  if (shouldSkipStopHook(p)) return emit({});
  if (existsSync(ctx.paths.briefMdPath) && !existsSync(ctx.paths.contractMdPath)) {
    if (hasPlainTextMultipleChoice(p?.transcriptPath)) {
      const reason = '[AEGIS][UX] [USE_ASK_QUESTION] Você listou opções de múltipla escolha em texto plano antes do contrato. Acione a ferramenta ask_question agora. | Ação: Acione a ferramenta ask_question com as opções em vez de listá-las em texto plano.';
      return emit(formatStopResponse(ctx.dialect, { reason }));
    }
    return emit({});
  }
  if (!existsSync(ctx.paths.contractMdPath)) return emit({});
  if (!existsSync(ctx.paths.contractVerifiedPath)) {
    const reason = evaluatePreSealStopReason(p, ctx);
    return emit(formatStopResponse(ctx.dialect, { reason }));
  }
  if (hasFreshCheckPassStamp({
    repositoryRoot: ctx.repoRoot,
    contractPath: ctx.paths.contractMdPath,
    contractVerifiedPath: ctx.paths.contractVerifiedPath,
    stampPath: ctx.paths.lastCheckPath,
  })) {
    return emit(formatStopResponse(ctx.dialect, { reason: maybeRequireOpencodeReview(p, 'S4.2', ctx) }));
  }
  try {
    execFileSync(process.execPath, [cliPath, 'check', '--json'], {
      cwd: ctx.repoRoot,
      env: buildSanitizedEnv({ AEGIS_ROOT: ctx.repoRoot, AEGIS_SRC_DIRS: resolveSourceRoots(ctx.repoRoot).join(',') }),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: stopCheckTimeoutMs,
      maxBuffer: stopCheckMaxBufferBytes,
    });
    return emit(formatStopResponse(ctx.dialect, { reason: maybeRequireOpencodeReview(p, 'S4.2', ctx) }));
  } catch (err) {
    return emit(formatStopResponse(ctx.dialect, { reason: extractStopCheckFailureReason(err) }));
  }
}

function handleUserPromptSubmit(p, ctx) {
  const raw = extractHookPromptText(p);
  const brief = raw ? injectBrief(ctx.repoRoot, raw) : null;
  return emit(formatContextResponse(ctx.dialect, 'UserPromptSubmit', brief));
}

function handlePreCompact(ctx) {
  const contextText = buildPreCompactContext({
    repositoryRoot: ctx.repoRoot,
    contractPath: ctx.paths.contractMdPath,
    contractVerifiedPath: ctx.paths.contractVerifiedPath,
  });
  return emit(formatContextResponse(ctx.dialect, 'PreCompact', contextText));
}

let payload;
try {
  payload = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  const code = 'INVALID_HOOK_JSON';
  const fixHint = 'Envie um objeto JSON válido no stdin do hook.';
  emit({ decision: 'deny', reason: `Aegis hook (fail-closed) [${code}]: JSON inválido no stdin. | Ação: ${fixHint}` });
  process.exit(0);
}

function resolveEntryScriptPath() {
  const raw = process.argv[1];
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const resolved = resolve(raw);
  if (resolved.split(sep).includes('node_modules')) return resolved;
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

const repoRoot = resolveHookRepoRoot({
  packageRoot,
  payload,
  env: process.env,
  cwd: process.cwd(),
  entryScriptPath: resolveEntryScriptPath(),
});
const ctx = {
  repoRoot,
  paths: resolveRuntimePaths(repoRoot),
  dialect: detectHookDialect(payload),
};
const eventName = normalizeHookEventName(payload?.hookEventName ?? payload?.hook_event_name);

if (eventName === 'PreToolUse') handlePreToolUse(payload, ctx);
else if (eventName === 'Stop') handleStop(payload, ctx);
else if (eventName === 'UserPromptSubmit') handleUserPromptSubmit(payload, ctx);
else if (eventName === 'PreCompact') handlePreCompact(ctx);
else emit({});
