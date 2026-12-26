import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import process from 'node:process';
import { injectEnvelope } from '../lib/lib/brief_injection.mjs';
import { evaluateEffectiveContractRisk, readSafeContract } from '../lib/lib/contract_verifier.mjs';
import {
  buildPreCompactContext,
  detectHookDialect,
  evaluateAntiBypass,
  evaluatePostCheckDiffReviewGate,
  evaluatePreSealReviewGate,
  evaluateShellSafety,
  extractHookPromptText,
  extractHookTargetPaths,
  extractHookToolInfo,
  formatContextResponse,
  formatPreToolUseResponse,
  formatStopResponse,
  isEditHookTool,
  isOfficialAegisHookTool,
  isReadOnlyHookTool,
  normalizeHookEventName,
  resolveHookRepoRoot,
  runStopCheck,
  shouldInjectPreInvocation,
  shouldSkipStopHook,
} from '../lib/lib/hook_runtime.mjs';
import { evaluateGuardPath } from '../lib/lib/path_guard.mjs';
import { hasFreshCheckPassStamp } from '../lib/lib/product_checker.mjs';
import {
  isInsideProductRoots,
  isProtectedPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveRuntimePaths,
  resolveSourceRoots,
} from '../lib/lib/workspace_observer.mjs';

const packageRoot = resolve(import.meta.dirname, '..');
const cliPath = resolve(packageRoot, 'lib/aegis_cli.mjs');
const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function formatDenyReason(code, reason, fixHint) {
  return `[AEGIS][GUARD] [${code}] ${reason}${fixHint ? ` | Ação: ${fixHint}` : ''}`;
}

function evaluateShellTool(command, repositoryRoot) {
  const decision = evaluateShellSafety(command, { repositoryRoot });
  return decision.allowed ? null : formatDenyReason(decision.code ?? 'SHELL_SAFETY_DENIED', decision.reason ?? 'Comando bloqueado.', decision.fixHint);
}

function isInsideArtifactDir(p, targetPath) {
  const raw = p?.artifactDirectoryPath;
  if (typeof raw !== 'string' || !raw.trim()) return false;
  return resolve(targetPath).startsWith(`${resolve(raw)}${sep}`);
}

function handlePreToolUse(p, ctx) {
  const { toolName, command, targetPath, isShellTool } = extractHookToolInfo(p);
  if (isOfficialAegisHookTool(toolName)) {
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: true, defer: true }));
  }
  // Fase 4 anti-bypass fail-closed: sem config legível não dá para saber se
  // há exceção selfDev declarada — nega em vez de liberar leitura de internos.
  let projectConfig;
  try {
    projectConfig = loadProjectConfig(ctx.repoRoot);
  } catch {
    const reason = formatDenyReason(
      'AEGIS_CONFIG_INVALID',
      'Configuração do projeto ilegível/inválida; hook nega por fail-closed até a config ser corrigida.',
      'Humano corrige .harness/config/project.json (JSON válido; selfDev booleano quando declarado).',
    );
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: false, reason }));
  }
  const antiBypass = evaluateAntiBypass({
    repositoryRoot: ctx.repoRoot,
    packageRoot,
    toolName,
    command: isShellTool ? command : null,
    targetPaths: extractHookTargetPaths(p),
    selfDev: projectConfig.selfDev,
  });
  if (isShellTool) {
    const shellDenyReason = evaluateShellTool(command, ctx.repoRoot);
    if (shellDenyReason !== null) {
      return emit(formatPreToolUseResponse(ctx.dialect, { allowed: false, reason: shellDenyReason }));
    }
    if (!antiBypass.allowed) {
      const reason = formatDenyReason(antiBypass.code, antiBypass.reason, antiBypass.fixHint);
      return emit(formatPreToolUseResponse(ctx.dialect, { allowed: false, reason }));
    }
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: true }));
  }
  if (!antiBypass.allowed) {
    // Edição em caminho já protegido mantém o código PROTECTED_PATH do
    // guard-path; o anti-bypass cobre o que o atalho pré-contrato liberaria.
    const rel = targetPath ? normalizeRepoRelativePath(ctx.repoRoot, targetPath) : null;
    const preserveProtectedCode = isEditHookTool(toolName) && rel !== null
      && isProtectedPath(rel, projectConfig.protectedPaths);
    if (!preserveProtectedCode) {
      const reason = formatDenyReason(antiBypass.code, antiBypass.reason, antiBypass.fixHint);
      return emit(formatPreToolUseResponse(ctx.dialect, { allowed: false, reason }));
    }
  }
  if (isReadOnlyHookTool(toolName)) {
    return emit(formatPreToolUseResponse(ctx.dialect, { allowed: true, defer: true }));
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
  if (rel && !isInsideProductRoots(rel, roots) && !existsSync(ctx.paths.contractJsonPath)) {
    // Internos/governança já foram negados pelo anti-bypass acima; o atalho
    // pré-contrato só libera o restante fora das raízes e não protegido.
    if (!isProtectedPath(rel, projectConfig.protectedPaths)) {
      return emit(formatPreToolUseResponse(ctx.dialect, { allowed: true }));
    }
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

function inspectTurnReviewState(transcriptPath, repoRoot) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim() || !existsSync(transcriptPath)) return null;
  try {
    const rawLines = readFileSync(transcriptPath, 'utf8').trim().split('\n');
    let ranReviewer = false;
    let editedContract = false;
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
      let entry;
      try { entry = JSON.parse(rawLines[i]); } catch { continue; }
      if (entry?.source === 'USER') break;
      const calls = Array.isArray(entry?.tool_calls) ? entry.tool_calls : [];
      for (const c of calls) {
        if (c?.name === 'run_command') {
          const cmd = String(c?.args?.CommandLine ?? c?.args?.command ?? '');
          if (opencodeReviewerCmdPattern.test(cmd)) ranReviewer = true;
        } else if (editToolNames.has(c?.name)) {
          const target = c?.args?.Path ?? c?.args?.TargetFile ?? c?.args?.path ?? c?.args?.targetFile;
          if (typeof target !== 'string' || !target.trim()) continue;
          const rel = normalizeRepoRelativePath(repoRoot, target);
          if (rel === '.harness/runtime/decision.json' || rel === '.harness/runtime/contract.json') editedContract = true;
        }
      }
    }
    return { ranReviewer, editedContract };
  } catch {
    return null;
  }
}

function maybeRequireOpencodeReview(p, stage, ctx, precomputedState = undefined) {
  // Proporcional ao risco: normal = auto-revisão; alto/ambíguo = reviewer
  // independente fail-closed (sem bypass por --skip-review nem por ausência
  // do OpenCode — outro reviewer independente satisfaz).
  const contractRead = readSafeContract(ctx.paths.contractMdPath, { repositoryRoot: ctx.repoRoot });
  if (contractRead.status !== 'OK') return null;
  const { risk, error } = evaluateEffectiveContractRisk({ data: contractRead.data, repositoryRoot: ctx.repoRoot });
  if (risk !== 'high' && !error) return null;
  const state = precomputedState === undefined
    ? inspectTurnReviewState(p?.transcriptPath, ctx.repoRoot)
    : precomputedState;
  if (!state || state.ranReviewer) return null;
  if (stage === 'S4.1' && state.editedContract) {
    const fixHint = 'Siga a skill opencode-reviewer e execute a auditoria S4.1 (~/.opencode/bin/opencode run --agent reviewer --archived --auto ...) antes de pedir o selo humano.';
    return `[AEGIS][REVIEW] [OPENCODE_REVIEW_REQUIRED] Contrato de risco alto criado/editado pré-selo sem auditoria S4.1 de reviewer independente neste turno. | Ação: ${fixHint}`;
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
  const turnState = inspectTurnReviewState(p?.transcriptPath, ctx.repoRoot);
  if (turnState) {
    return maybeRequireOpencodeReview(p, 'S4.1', ctx, turnState);
  }
  const code = reviewGate.code ?? 'INDEPENDENT_REVIEW_REQUIRED';
  return `[AEGIS][REVIEW] [${code}] ${reviewGate.reason}${reviewGate.fixHint ? ` | Ação: ${reviewGate.fixHint}` : ''}`;
}

function evaluatePostCheckStopReason(ctx) {
  const gate = evaluatePostCheckDiffReviewGate({
    repositoryRoot: ctx.repoRoot,
    contractPath: ctx.paths.contractMdPath,
    contractVerifiedPath: ctx.paths.contractVerifiedPath,
    lastCheckPath: ctx.paths.lastCheckPath,
    diffReviewStampPath: ctx.paths.diffReviewStampPath,
  });
  if (gate.ok) return null;
  const code = gate.code ?? 'DIFF_REVIEW_REQUIRED';
  return `[AEGIS][REVIEW] [${code}] ${gate.reason}${gate.fixHint ? ` | Ação: ${gate.fixHint}` : ''}`;
}

function handleStop(p, ctx) {
  if (shouldSkipStopHook(p)) return emit({});
  if (existsSync(ctx.paths.briefMdPath) && !existsSync(ctx.paths.contractJsonPath)) {
    if (hasPlainTextMultipleChoice(p?.transcriptPath)) {
      const reason = '[AEGIS][UX] [USE_ASK_QUESTION] Você listou opções de múltipla escolha em texto plano antes do contrato. Acione a ferramenta ask_question agora. | Ação: Acione a ferramenta ask_question com as opções em vez de listá-las em texto plano.';
      return emit(formatStopResponse(ctx.dialect, { reason }));
    }
    return emit({});
  }
  if (!existsSync(ctx.paths.contractJsonPath)) return emit({});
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
    return emit(formatStopResponse(ctx.dialect, { reason: evaluatePostCheckStopReason(ctx) }));
  }
  const checkRes = runStopCheck({
    repositoryRoot: ctx.repoRoot,
    cliPath,
    sourceRoots: resolveSourceRoots(ctx.repoRoot),
  });
  if (!checkRes.ok) {
    return emit(formatStopResponse(ctx.dialect, { reason: checkRes.reason }));
  }
  return emit(formatStopResponse(ctx.dialect, { reason: evaluatePostCheckStopReason(ctx) }));
}

function handlePreInvocation(p, ctx) {
  if (!shouldInjectPreInvocation(p)) return emit({});
  const raw = extractHookPromptText(p);
  const brief = raw ? injectEnvelope(ctx.repoRoot, raw) : null;
  return emit(formatContextResponse(ctx.dialect, 'PreInvocation', brief));
}

function handleUserPromptSubmit(p, ctx) {
  const raw = extractHookPromptText(p);
  const brief = raw ? injectEnvelope(ctx.repoRoot, raw) : null;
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
else if (eventName === 'PreInvocation') handlePreInvocation(payload, ctx);
else if (eventName === 'UserPromptSubmit') handleUserPromptSubmit(payload, ctx);
else if (eventName === 'PreCompact') handlePreCompact(ctx);
else emit({});
