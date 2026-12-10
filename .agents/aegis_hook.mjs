import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import process from 'node:process';
import { extractContractRisk, readSafeContractText, resolveGitHeadSha } from '../lib/lib/contract_verifier.mjs';
import { evaluateGuardPath } from '../lib/lib/path_guard.mjs';
import { hasFreshCheckPassStamp } from '../lib/lib/product_checker.mjs';
import { hasDeclaredExclusion } from '../lib/lib/source_evidence.mjs';
import { buildSanitizedEnv } from '../lib/lib/subprocess_env.mjs';
import { isInsideProductRoots, normalizeRepoRelativePath, resolveRuntimePaths, resolveSourceRoots } from '../lib/lib/workspace_observer.mjs';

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
        reason: formatDenyReason(code, 'Aprovação humana obrigatória: a IA só pode rodar ./aegis verify-contract --dry-run; peça ao humano para selar no terminal.', fixHint),
      });
    }
    if (/(?:contract-verified|last-check)\.json/u.test(cmd) && /(?:>|>>|\btee\b|\bcp\b|\bmv\b|\bwriteFile|\bopen\s*\()/iu.test(cmd)) {
      const code = 'STAMP_WRITE_FORBIDDEN';
      const fixHint = 'Nunca grave selos em .harness/runtime/*.json; use o fluxo ./aegis verify-contract (humano) e ./aegis check.';
      return emit({
        decision: 'deny',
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
  return emit({ decision: 'deny', reason: formatDenyReason(code, d.reason, fixHint) });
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

function inspectTurnReviewState(transcriptPath, sourceRoots) {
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

function maybeRequireOpencodeReview(p, stage) {
  // Proporcional ao risco: normal = auto-revisão; alto/ambíguo = reviewer
  // independente fail-closed (sem bypass por --skip-review nem por ausência
  // do OpenCode — outro reviewer independente satisfaz).
  const contractRead = readSafeContractText(paths.contractMdPath);
  if (contractRead.status !== 'OK') return null;
  const { risk, error } = extractContractRisk(contractRead.text);
  if (risk !== 'high' && !error) return null;
  const state = inspectTurnReviewState(p?.transcriptPath, resolveSourceRoots(repoRoot));
  if (!state || state.ranReviewer) return null;
  if (stage === 'S4.1' && state.editedContract) {
    const code = 'OPENCODE_REVIEW_REQUIRED';
    const fixHint = 'Siga a skill opencode-reviewer e execute a auditoria S4.1 (~/.opencode/bin/opencode run --agent reviewer --archived --auto ...) antes de pedir o selo humano.';
    return {
      decision: 'continue',
      reason: `[AEGIS][REVIEW] [${code}] Contrato de risco alto criado/editado pré-selo sem auditoria S4.1 de reviewer independente neste turno. | Ação: ${fixHint}`,
    };
  }
  if (stage === 'S4.2' && state.editedProduct) {
    const code = 'OPENCODE_DIFF_REVIEW_REQUIRED';
    const fixHint = 'Siga a skill opencode-reviewer e execute a auditoria S4.2 (~/.opencode/bin/opencode run --agent reviewer --archived --auto ...) sobre o git diff e testes (reexecute ./aegis check se ajustar algo).';
    return {
      decision: 'continue',
      reason: `[AEGIS][REVIEW] [${code}] Código alterado sob contrato selado de risco alto sem auditoria S4.2 de reviewer independente neste turno. | Ação: ${fixHint}`,
    };
  }
  return null;
}

function handleStop(p) {
  if (p?.continuationActive || p?.stopHookActive || Number(p?.executionNum ?? 0) > 0 || p?.terminationReason !== 'NO_TOOL_CALL') return emit({});
  if (existsSync(paths.briefMdPath) && !existsSync(paths.contractMdPath)) {
    if (hasPlainTextMultipleChoice(p?.transcriptPath)) {
      const code = 'USE_ASK_QUESTION';
      const fixHint = 'Acione a ferramenta ask_question com as opções em vez de listá-las em texto plano.';
      return emit({
        decision: 'continue',
        reason: `[AEGIS][UX] [${code}] Você listou opções de múltipla escolha em texto plano antes do contrato. Acione a ferramenta ask_question agora. | Ação: ${fixHint}`,
      });
    }
    return emit({});
  }
  if (!existsSync(paths.contractMdPath)) return emit({});
  if (!existsSync(paths.contractVerifiedPath)) {
    const contractRead = readSafeContractText(paths.contractMdPath);
    if (contractRead.status === 'OK') {
      const reviewReminder = maybeRequireOpencodeReview(p, 'S4.1');
      if (reviewReminder) return emit(reviewReminder);
    }
    return emit({});
  }
  if (hasFreshCheckPassStamp({
    repositoryRoot: repoRoot,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    stampPath: paths.lastCheckPath,
  })) {
    const diffReviewReminder = maybeRequireOpencodeReview(p, 'S4.2');
    return emit(diffReviewReminder ?? {});
  }
  try {
    execFileSync(process.execPath, [resolve(repoRoot, 'lib/aegis_cli.mjs'), 'check', '--json'], {
      cwd: repoRoot,
      env: buildSanitizedEnv({ AEGIS_ROOT: repoRoot, AEGIS_SRC_DIRS: resolveSourceRoots(repoRoot).join(',') }),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const diffReviewReminder = maybeRequireOpencodeReview(p, 'S4.2');
    return emit(diffReviewReminder ?? {});
  } catch (err) {
    const rawReason = String(err?.stderr || err?.message || 'Falha em ./aegis check').trim();
    let code = 'CHECK_FAILED';
    let fixHint = 'Rode ./aegis check, corrija as falhas reportadas e tente concluir novamente.';
    let reason = `[AEGIS][CHECK] FAIL [${code}] — ${rawReason} | Ação: ${fixHint}`;
    try {
      const failedSteps = (JSON.parse(String(err?.stdout || '')).results ?? []).filter((r) => !r.ok);
      if (failedSteps.length > 0) {
        const codes = [...new Set(failedSteps.map((r) => r.code).filter(Boolean))];
        code = codes[0] ?? 'CHECK_FAILED';
        fixHint = failedSteps.map((r) => r.fixHint).find(Boolean) ?? fixHint;
        const summaryText = failedSteps
          .map((r) => `${r.name}: ${r.summary}${(r.details ?? []).length ? ` (${r.details.slice(0, 3).join(' | ')})` : ''}`)
          .join('; ');
        reason = `[AEGIS][CHECK] FAIL [${code}] — ${summaryText} | Ação: ${fixHint}`;
      }
    } catch { /* fallback */ }
    return emit({ decision: 'continue', reason });
  }
}

// Roteamento conservador: demanda que nomeia caminho de arquivo existente a
// IDE resolve num grep — brief redundante. Exclusão declarada injeta mesmo
// assim, para a curadoria (excluídos marcados) valer.
function namesExistingFile(prompt) {
  for (const m of prompt.matchAll(/(?:^|[\s`'"(])(\.?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?=$|[\s`'"):,;!?])/gu)) {
    const token = m[1].replace(/[.,;:!?]+$/u, '').replace(/:L?\d+(?::\d+|-L?\d+)?$/u, '');
    if (!/\.[A-Za-z0-9]+$/u.test(token)) continue;
    const rel = normalizeRepoRelativePath(repoRoot, token);
    if (rel && existsSync(resolve(repoRoot, rel))) return true;
  }
  return false;
}

// Discovery sem turno do modelo: gera o brief antes do 1º turno e injeta como
// contexto adicional. Fail-open total — qualquer erro só significa não injetar.
function handleUserPromptSubmit(p) {
  try {
    const raw = [p?.prompt, p?.text, p?.message, p?.content].find((v) => typeof v === 'string');
    const prompt = (raw ?? '').trim();
    if (prompt.length < 12 || prompt.startsWith('/') || prompt.includes('--skip-brief')) return emit({});
    if (existsSync(paths.contractMdPath)) return emit({});
    if (!hasDeclaredExclusion(prompt) && namesExistingFile(prompt)) return emit({});
    const hash = createHash('sha256').update(`${prompt}\0${resolveGitHeadSha(repoRoot) ?? ''}`).digest('hex');
    const dedupePath = resolve(paths.runtimeDir, 'brief-injected.json');
    try {
      if (JSON.parse(readFileSync(dedupePath, 'utf8'))?.hash === hash) return emit({});
    } catch { /* sem registro anterior */ }
    execFileSync(process.execPath, [resolve(repoRoot, 'lib/aegis_cli.mjs'), 'brief', prompt], {
      cwd: repoRoot,
      env: buildSanitizedEnv({ AEGIS_ROOT: repoRoot, AEGIS_SRC_DIRS: resolveSourceRoots(repoRoot).join(',') }),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 25_000,
    });
    const brief = readFileSync(paths.briefMdPath, 'utf8');
    if (!brief.trim()) return emit({});
    mkdirSync(paths.runtimeDir, { recursive: true });
    writeFileSync(dedupePath, `${JSON.stringify({ hash })}\n`);
    return emit({
      additionalContext: brief,
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: brief },
    });
  } catch {
    return emit({});
  }
}

let payload;
try { payload = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch {
  const code = 'INVALID_HOOK_JSON';
  const fixHint = 'Envie um objeto JSON válido no stdin do hook.';
  emit({ decision: 'deny', reason: `Aegis hook (fail-closed) [${code}]: JSON inválido no stdin. | Ação: ${fixHint}` });
  process.exit(0);
}
if (payload?.hookEventName === 'PreToolUse') handlePreToolUse(payload);
else if (payload?.hookEventName === 'Stop') handleStop(payload);
else if (payload?.hookEventName === 'UserPromptSubmit') handleUserPromptSubmit(payload);
else emit({});
