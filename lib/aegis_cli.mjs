import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';
import { buildCheckReport, formatCheckReportMarkdown, formatCheckReportSummary } from './lib/check_report.mjs';
import { buildDemandBrief, projectBriefJson, renderBriefMarkdown } from './lib/brief_renderer.mjs';
import {
  independentReviewError,
  resolveGitHeadSha,
  verifyContractMarkdown,
  writeReviewStamp,
} from './lib/contract_verifier.mjs';
import { executeActCommand, executeApplyCommand, executeHandoffCommand, executeMigrateContractCommand, executeNextCommand, executeObserveCommand } from './lib/flow_control.mjs';
import { applyMcpPlan, executeInstallMcpCommand, MCP_IDES, planMcpInstall } from './lib/mcp_installer.mjs';
import { recordDiffReviewForCli } from './lib/diff_review.mjs';
import { evaluatePreCommitGate, formatDoctorReport, formatPreCommitReport, runHarnessDoctor } from './lib/doctor.mjs';
import { applyContractContinuityCheck, detectCodingAgentEnv, executeVerifyContract } from './lib/human_seal.mjs';
import { resolveIssueDemand } from './lib/issue_intake.mjs';
import { emitGateFailure } from './lib/gate_event.mjs';
import { evaluateGuardPath } from './lib/path_guard.mjs';
import { clearCheckPassStamp, collectReviewDeltaPacket, formatCheckReport, formatProjectAuditSummary, runProductCheck, runProjectAudit, verifyStagedCheckPass, writeCheckPassStamp } from './lib/product_checker.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics, writeInitArtifacts } from './lib/project_onboarding.mjs';
import { readSafeJson, removeSafePath, writeFilesOrderedSafeSync } from './lib/safe_fs.mjs';
import { buildActionEnvelope, deriveTrustState, formatTrustExplanation } from './lib/trust_state.mjs';
import {
  captureDemand,
  inspectWorkspaceFreshness,
  observeWorkspace,
  readCachedSkeleton,
  resolveRuntimePaths,
} from './lib/workspace_observer.mjs';
import { aegisCommand } from './lib/command_name.mjs';
import { parseBriefArgs, parseCheckArgs, parseGuardPathArgs, parseInitArgs, parseJsonOnlyArgs, parseRecordReviewArgs, parseReportArgs, parseStatusArgs, printCheckHelp, printHelp } from './lib/cli_args.mjs';
import { buildSanitizedGitEnv } from './lib/subprocess_env.mjs';
import { isReviewerConfigOnlyChange } from './lib/scope_guard.mjs';

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function readBriefMeta(paths) {
  const readRes = readSafeJson(paths.briefMetaPath, { repositoryRoot: paths.root });
  return readRes.status === 'OK' ? readRes.value : null;
}

async function resolveBriefDemand(paths, previousMeta, { useIssue, positional }) {
  if (useIssue) {
    const resolved = await resolveIssueDemand(positional, { repositoryRoot: paths.root });
    return { demandText: resolved.demandText, maxBytes: resolved.maxBytes, sourceRef: resolved.issueRef };
  }
  if (positional.length === 0 && typeof previousMeta?.intent === 'string' && previousMeta.intent.trim().length > 0) {
    return { demandText: previousMeta.intent, maxBytes: undefined, sourceRef: previousMeta.sourceRef ?? null };
  }
  if (positional.length !== 1) throw new Error(`invalid_demand_arity — uso: ${aegisCommand} brief "<demanda>"`);
  return { demandText: positional[0], maxBytes: undefined, sourceRef: null };
}

function formatBriefSummary(brief, markdown) {
  const dirty = brief.dirtyOutsideProduct ?? [];
  const dirtyShown = dirty.slice(0, 6).join(', ') + (dirty.length > 6 ? ` (+${dirty.length - 6})` : '');
  const topoSuffix = brief.topography ? ` · mapa topográfico: ${Object.keys(brief.topography).length} arquivos` : '';
  const reasons = brief.discovery.reasons.length > 0 ? ` (${brief.discovery.reasons.join(', ')})` : '';
  const lines = [
    `[AEGIS][BRIEF] OK .harness/runtime/brief.md (${Buffer.byteLength(markdown, 'utf8')} B) · ${brief.discovery.status}${reasons} · ${brief.coverage.excerptedPaths.length}/${brief.coverage.observedTextFileCount} arquivos · ${brief.skeletonSymbols.length} símbolos${topoSuffix}`,
  ];
  if (dirty.length > 0) {
    lines.push(`- AVISO: working tree tem alterações fora da fronteira (${dirtyShown}) — commite ou faça stash antes de selar para evitar fail-fast no ${aegisCommand} check.`);
  }
  const delta = brief.reviewDelta;
  if (delta?.available && delta.totals && delta.totals.files > 0) {
    lines.push(`- delta do reviewer: base ${delta.baseCommitSha?.slice(0, 12)} · ${delta.totals.files} arquivo(s) alterado(s) (+${delta.totals.insertions}/-${delta.totals.deletions}) desde o último brief.`);
  }
  return `${lines.join('\n')}\n`;
}

/** @param {any} paths @param {string} demandText @param {{ maxBytes?: number | undefined, sourceRef?: string | null, explicitFiles?: string[] }} [options] */
async function generateBrief(paths, demandText, { maxBytes, sourceRef = null, explicitFiles = [] } = {}) {
  const previousMeta = readBriefMeta(paths);
  const intent = captureDemand([demandText], maxBytes ? { maxBytes } : {});
  const cachedSkeleton = await readCachedSkeleton(paths);
  const workspaceObservation = observeWorkspace(paths.root, {
    cachedWorkspaceSkeleton: cachedSkeleton,
    cachedSnapshotDigest: previousMeta?.sourceSnapshotDigest ?? null,
  });

  const brief = buildDemandBrief({
    repositoryRoot: paths.root,
    intent,
    workspaceObservation,
    explicitTargetPaths: explicitFiles,
    previousCandidatePaths: previousMeta?.excerptedPaths ?? [],
    sourceRef,
  });
  brief.reviewDelta = collectReviewDeltaPacket({ repositoryRoot: paths.root, baseCommitSha: previousMeta?.baseCommitSha ?? null, excludedPaths: brief.excludedPaths });
  const markdown = renderBriefMarkdown(brief);
  const baseCommitSha = resolveGitHeadSha(paths.root);

  // Ordenado com rollback; brief-meta.json por último = marcador de commit.
  writeFilesOrderedSafeSync([
    { path: paths.skeletonJsonPath, content: `${JSON.stringify({
      sourceSnapshotDigest: brief.sourceSnapshotDigest,
      workspaceSkeleton: workspaceObservation.workspaceSkeleton,
    })}\n` },
    { path: paths.briefMdPath, content: markdown },
    // JSON é o formato primário do modelo; brief.md é render de evidência.
    { path: paths.briefJsonPath, content: `${JSON.stringify(projectBriefJson(brief))}\n` },
    { path: paths.briefMetaPath, content: `${JSON.stringify({
      schema: 'aegis.brief_meta.v1',
      intent,
      baseCommitSha,
      sourceSnapshotDigest: brief.sourceSnapshotDigest,
      sourceRef: brief.sourceRef,
      excerptedPaths: brief.coverage.excerptedPaths,
      observedTextFileCount: brief.coverage.observedTextFileCount,
      discoveryStatus: brief.discovery.status,
      discoveryReasons: brief.discovery.reasons,
      briefBytes: Buffer.byteLength(markdown, 'utf8'),
    }, null, 2)}\n` },
  ], { repositoryRoot: paths.root });

  return { brief, markdown };
}

async function handleBrief(paths, args) {
  const { useIssue, emitJson, explicitFiles, positional } = parseBriefArgs(args);
  const previousMeta = readBriefMeta(paths);
  const { demandText, maxBytes, sourceRef } = await resolveBriefDemand(paths, previousMeta, { useIssue, positional });
  const { brief, markdown } = await generateBrief(paths, demandText, { maxBytes, sourceRef, explicitFiles });
  if (emitJson) printJson(projectBriefJson(brief));
  else process.stdout.write(formatBriefSummary(brief, markdown));
}

function cheapEnvelope(paths, allowPaths = []) {
  return buildActionEnvelope(deriveTrustState({ repositoryRoot: paths.root, paths, mode: 'guard', allowPaths }));
}

async function handleVerifyContract(paths, args) {
  const exitCode = await executeVerifyContract({
    paths,
    args,
    env: process.env,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    stderrIsTTY: Boolean(process.stderr.isTTY),
  });
  if (exitCode !== 0) process.exitCode = exitCode;
}

function emitReviewFailureEvent(outcome) {
  emitGateFailure((chunk) => process.stderr.write(chunk), {
    command: 'record-review',
    gate: outcome.stage === 'S4.2' ? 'diff-review' : 'review',
    code: outcome.code ?? 'CONTRACT_REVIEW_REQUIRED',
    fixHint: outcome.fixHint ?? null,
  });
}

function emitReviewOutcome(paths, outcome, emitJson) {
  if (emitJson) {
    printJson({ ...outcome, ...cheapEnvelope(paths) });
    if (!outcome.ok) {
      emitReviewFailureEvent(outcome);
      process.exitCode = 1;
    }
    return;
  }
  if (!outcome.ok) {
    const hint = outcome.fixHint ? [`  Ação [${outcome.code}]: ${outcome.fixHint}`] : [];
    process.stderr.write([`[AEGIS][REVIEW] FAIL (${outcome.errors.length} erro(s))`, ...outcome.errors.map((e) => `- ${e}`), ...hint].join('\n') + '\n');
    emitReviewFailureEvent(outcome);
    process.exitCode = 1;
    return;
  }
  const detail = outcome.verdict === 'PASS'
    ? `carimbo ${outcome.stage} gravado em ${outcome.stampPath}`
    : `humano assumiu o pulo da auditoria ${outcome.stage}; carimbo gravado em ${outcome.stampPath}`;
  process.stdout.write(`[AEGIS][REVIEW] ${outcome.verdict} (${detail})\n`);
}

function verifyContractForReview(paths, verdict, reviewerId, reviewDigest) {
  const meta = readBriefMeta(paths);
  const result = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: paths.contractMdPath, expectedSnapshotDigest: meta?.sourceSnapshotDigest ?? null });
  applyContractContinuityCheck(result, { paths, baseCommitSha: meta?.baseCommitSha ?? resolveGitHeadSha(paths.root) });
  const gateError = independentReviewError({ repositoryRoot: paths.root, risk: result.risk, verdict, reviewerId, reviewDigest });
  if (gateError) result.errors.push(gateError);
  return result;
}

function recordReviewFromProtocol(paths, { stage, verdict, reviewerId, reviewDigest }) {
  const args = [verdict, '--stage', stage, '--json'];
  if (reviewerId) args.push('--reviewer', reviewerId);
  if (reviewDigest) args.push('--review-digest', reviewDigest);
  return handleRecordReview(paths, args, { emit: false });
}

async function handleRecordReview(paths, args, { emit = true } = {}) {
  const { verdict, reviewerId, reviewDigest, stage, emitJson } = parseRecordReviewArgs(args);
  const finish = (outcome) => { if (emit) emitReviewOutcome(paths, outcome, emitJson); return outcome; };
  if (stage === 'S4.2') {
    return finish(await recordDiffReviewForCli({ paths, verdict, reviewerId, reviewDigest }));
  }
  if (verdict === 'SKIP') {
    const agentEnv = detectCodingAgentEnv(process.env);
    if (agentEnv) {
      return finish({ ok: false, stage: 'S4.1', code: 'CONTRACT_REVIEW_REQUIRED',
        errors: [`Registro SKIP exclusivo do humano no terminal: sessão de agente detectada (${agentEnv}); peça ao humano rodar ${aegisCommand} record-review SKIP ou registre o PASS da auditoria S4.1.`] });
    }
  }
  const result = verifyContractForReview(paths, verdict, reviewerId, reviewDigest);
  if (result.errors.length > 0) {
    return finish({ ok: false, stage: 'S4.1', code: 'CONTRACT_REVIEW_REQUIRED', errors: result.errors });
  }
  await writeReviewStamp({ stampPath: paths.reviewStampPath, contractText: result.contractText ?? '', verdict, reviewerId, reviewDigest, repositoryRoot: paths.root });
  return finish({ ok: true, stage: 'S4.1', verdict, stampPath: '.harness/runtime/contract-review.json' });
}

async function syncStrictCheckStamp(paths, report) {
  if (report.ok) {
    const wrote = await writeCheckPassStamp({
      repositoryRoot: paths.root,
      contractPath: paths.contractMdPath,
      contractVerifiedPath: paths.contractVerifiedPath,
      stampPath: paths.lastCheckPath,
      scenarioTrace: report.scenarioTrace,
      expectedTreeSha: report.treeSha ?? null,
    });
    if (!wrote) clearCheckPassStamp(paths.lastCheckPath, { repositoryRoot: paths.root });
  } else {
    clearCheckPassStamp(paths.lastCheckPath, { repositoryRoot: paths.root });
  }
}

function emitCheckFailureEvent(report) {
  const failures = Array.isArray(report.results) ? report.results.filter((step) => !step.ok) : [];
  const primary = failures[0] ?? {};
  emitGateFailure((chunk) => process.stderr.write(chunk), {
    command: 'check',
    gate: 'check',
    code: primary.code ?? 'CHECK_FAILED',
    fixHint: primary.fixHint ?? null,
    codes: failures.map((step) => step.code).filter(Boolean),
  });
}

function emitCheckOutcome({ report, emitJson, warnOnly }) {
  const hasFatalCiInput = report.results.some((step) => !step.ok && step.code === 'CI_BASE_REF_INVALID');
  const shouldFailExit = !report.ok && (!warnOnly || hasFatalCiInput);
  if (emitJson) {
    printJson(report);
    if (!report.ok) emitCheckFailureEvent(report);
    if (shouldFailExit) process.exitCode = 1;
    return;
  }
  const formatted = formatCheckReport(report);
  if (report.ok) {
    process.stdout.write(formatted);
  } else {
    process.stderr.write(formatted);
    emitCheckFailureEvent(report);
    if (shouldFailExit) process.exitCode = 1;
  }
}

async function handleCheck(paths, args) {
  if (args.includes('--help') || args.includes('-h')) {
    printCheckHelp();
    return;
  }
  const parsed = parseCheckArgs(args);
  const report = runProductCheck({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    skipDiff: parsed.skipDiff,
    allowPaths: parsed.allowPaths,
    allowOutsidePaths: parsed.allowOutsidePaths,
    targeted: parsed.targeted,
    ci: parsed.ci,
    baseRef: parsed.baseRef,
    warnOnly: parsed.warnOnly,
    receiptPath: parsed.receiptPath,
  });
  const isStrictContractCheck = !parsed.ci && !parsed.warnOnly && !parsed.skipDiff && !parsed.targeted
    && parsed.allowPaths.length === 0 && parsed.allowOutsidePaths.length === 0;
  if (isStrictContractCheck) await syncStrictCheckStamp(paths, report);
  emitCheckOutcome({ report, emitJson: parsed.emitJson, warnOnly: parsed.warnOnly });
}

function emitSimpleGate(result, { emitJson, formatText, command, gate }) {
  if (emitJson) printJson(result);
  else (result.ok ? process.stdout : process.stderr).write(formatText(result));
  if (!result.ok) {
    emitGateFailure((chunk) => process.stderr.write(chunk), {
      command,
      gate,
      code: result.code ?? 'FAIL',
      fixHint: result.fixHint ?? null,
    });
    process.exitCode = 1;
  }
}

function stagedGateInput(paths) {
  return {
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    briefMetaPath: paths.briefMetaPath,
    stampPath: paths.lastCheckPath,
  };
}

function handleVerifyStaged(paths, args) {
  emitSimpleGate(verifyStagedCheckPass(stagedGateInput(paths)), {
    emitJson: parseJsonOnlyArgs(args).emitJson,
    command: 'verify-staged',
    gate: 'staged',
    formatText: (r) => (r.ok
      ? `[AEGIS][STAGED] PASS — ${r.reason}\n`
      : `[AEGIS][STAGED] FAIL [${r.code}] — ${r.reason}\n  Ação: ${r.fixHint}\n`),
  });
}


function emitCloseFailure(emitJson, code, errors, { extra = {}, emit = true } = {}) {
  const outcome = { schema: 'aegis.close.v1', ok: false, code, errors, ...extra };
  if (!emit) return outcome;
  if (emitJson) printJson(outcome);
  else process.stderr.write(`[AEGIS][CLOSE] FAIL [${code}] — ${errors[0] ?? code}\n`);
  emitGateFailure((chunk) => process.stderr.write(chunk), { command: 'close', gate: 'close', code, fixHint: errors[0] ?? null });
  process.exitCode = 1;
  return outcome;
}

function stageAuthorizedPaths(paths, authorizedPaths) {
  execFileSync('git', ['add', '-A', '--', ...authorizedPaths], {
    cwd: paths.root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, env: buildSanitizedGitEnv(),
  });
}


function emitCloseCheckFailure(emitJson, report, emit = true) {
  if (emitJson || !emit) {
    return emitCloseFailure(true, 'CHECK_FAILED', report.results.filter((step) => !step.ok).map((step) => `${step.name}: ${step.summary}`), { extra: { check: report }, emit });
  }
  process.stderr.write(formatCheckReport(report));
  emitCheckFailureEvent(report);
  process.exitCode = 1;
  return { schema: 'aegis.close.v1', ok: false, code: 'CHECK_FAILED', errors: [], check: report };
}

function buildCloseSuccessOutcome(contract, report, staged) {
  return {
    schema: 'aegis.close.v1', ok: true, code: 'CLOSE_PASS',
    authorizedPaths: contract.authorizedPaths,
    check: { ok: true, results: report.results.map((step) => ({ name: step.name, ok: step.ok, summary: step.summary })) },
    staged,
  };
}

async function stageAndCheckForClose(paths, contract, fail) {
  try {
    // Config do reviewer feita pelo humano entra no stage junto aos
    // autorizados; unstaged ela bloquearia o gate staged/terminal.
    const reviewerConfig = '.harness/config/project.json';
    const extra = isReviewerConfigOnlyChange(paths.root, reviewerConfig) ? [reviewerConfig] : [];
    stageAuthorizedPaths(paths, [...contract.authorizedPaths, ...extra]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, outcome: fail('CLOSE_STAGE_FAILED', [`git add dos autorizados falhou: ${message}`]) };
  }
  const report = runProductCheck({ repositoryRoot: paths.root, contractPath: paths.contractMdPath });
  await syncStrictCheckStamp(paths, report);
  return { ok: report.ok, report, outcome: null };
}

function emitCloseSuccess(emitJson, outcome, contract) {
  if (emitJson) printJson(outcome);
  else process.stdout.write(`[AEGIS][CLOSE] PASS stage+check+staged (${contract.authorizedPaths.length} autorizado(s))\n`);
}

function closeContractFailure(contract, fail) {
  const errors = contract.errors.length ? contract.errors : ['Contrato ativo inválido ou sem arquivos autorizados.'];
  return fail(contract.failureCode ?? 'CONTRACT_INVALID', errors);
}

async function handleClose(paths, args, { emit = true } = {}) {
  const { emitJson } = parseJsonOnlyArgs(args);
  const contract = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: paths.contractMdPath });
  const fail = (code, errors, extra = {}) => emitCloseFailure(emitJson, code, errors, { extra, emit });
  if (!contract.ok || contract.authorizedPaths.length === 0) return closeContractFailure(contract, fail);
  const checked = await stageAndCheckForClose(paths, contract, fail);
  if (!checked.ok) return checked.outcome ?? emitCloseCheckFailure(emitJson, checked.report, emit);
  const { report } = checked;
  const staged = evaluatePreCommitGate(stagedGateInput(paths));
  if (!staged.ok) {
    return fail(staged.code ?? 'STAGED_CHECK_STALE', [staged.reason ?? 'Gate staged falhou.'], { staged });
  }
  const outcome = buildCloseSuccessOutcome(contract, report, staged);
  if (emit) emitCloseSuccess(emitJson, outcome, contract);
  return outcome;
}

function handlePreCommit(paths, args) {
  emitSimpleGate(evaluatePreCommitGate(stagedGateInput(paths)), {
    emitJson: parseJsonOnlyArgs(args).emitJson,
    command: 'pre-commit',
    gate: 'pre-commit',
    formatText: formatPreCommitReport,
  });
}

function handleDoctor(paths, args) {
  emitSimpleGate(runHarnessDoctor(paths.root), {
    emitJson: parseJsonOnlyArgs(args).emitJson,
    command: 'doctor',
    gate: 'doctor',
    formatText: formatDoctorReport,
  });
}

function handleReport(paths, args) {
  const { emitJson, markdown, explain } = parseReportArgs(args);
  if (explain) {
    const snapshot = deriveTrustState({ repositoryRoot: paths.root, paths, mode: 'report' });
    process.stdout.write(formatTrustExplanation(snapshot));
    return;
  }
  const report = buildCheckReport({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    lastCheckPath: paths.lastCheckPath,
    reviewStampPath: paths.reviewStampPath,
    contractVerifiedPath: paths.contractVerifiedPath,
  });
  if (emitJson) printJson(report);
  else if (markdown) process.stdout.write(formatCheckReportMarkdown(report));
  else process.stdout.write(formatCheckReportSummary(report));
}

function emitGuardDenyEvent(decision) {
  emitGateFailure((chunk) => process.stderr.write(chunk), {
    command: 'guard-path',
    gate: 'guard',
    code: decision.code ?? 'GUARD_DENIED',
    fixHint: decision.fixHint ?? null,
  });
}

function handleGuardPath(paths, args) {
  const { allowPaths, targetPath, emitJson } = parseGuardPathArgs(args);
  const decision = evaluateGuardPath({
    repositoryRoot: paths.root,
    targetPath,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    allowPaths,
  });
  if (emitJson) {
    printJson({ ...decision, ...cheapEnvelope(paths, allowPaths) });
    if (!decision.allowed) {
      emitGuardDenyEvent(decision);
      process.exitCode = 1;
    }
    return;
  }
  if (decision.allowed) {
    process.stdout.write(`[AEGIS][GUARD] ALLOW ${decision.path}\n`);
    return;
  }
  const codeTag = decision.code ? ` [${decision.code}]` : '';
  const hintSuffix = decision.fixHint ? ` | Ação: ${decision.fixHint}` : '';
  process.stderr.write(`[AEGIS][GUARD] DENY${codeTag} ${decision.path} — ${decision.reason}${hintSuffix}\n`);
  emitGuardDenyEvent(decision);
  process.exitCode = 1;
}

function buildStatusPayload({ paths, snapshot, meta, freshness, runAudit }) {
  const { contract } = snapshot;
  const riskExtras = contract.present
    ? { declaredRisk: contract.declaredRisk, riskSignals: contract.riskSignals }
    : {};
  return {
    status: snapshot.legacyStatus,
    ...buildActionEnvelope(snapshot),
    trust: snapshot.trust,
    briefPath: snapshot.hasBrief ? '.harness/runtime/brief.md' : null,
    contractPath: contract.present ? '.harness/runtime/contract.md' : null,
    contractVerified: contract.sealed,
    risk: contract.risk,
    ...riskExtras,
    architectureDigest: snapshot.architectureDigest,
    scenarioTrace: contract.scenarioTrace,
    workspaceFreshness: freshness.workspaceFreshness,
    observedTextFileCount: meta?.observedTextFileCount ?? null,
    diagnostics: inspectHarnessDiagnostics(paths.root),
    reviewDelta: collectReviewDeltaPacket({ repositoryRoot: paths.root, baseCommitSha: meta?.baseCommitSha ?? null }),
    ...(runAudit ? { audit: runProjectAudit({ repositoryRoot: paths.root }) } : {}),
  };
}

function handleStatus(paths, args = []) {
  const { runAudit, explain } = parseStatusArgs(args);
  const snapshot = deriveTrustState({ repositoryRoot: paths.root, paths, mode: 'status' });
  if (explain) {
    process.stdout.write(formatTrustExplanation(snapshot));
    return;
  }
  const meta = readBriefMeta(paths);
  const freshness = inspectWorkspaceFreshness(paths.root, meta?.sourceSnapshotDigest ?? null);
  printJson(buildStatusPayload({ paths, snapshot, meta, freshness, runAudit }));
}

function renderInitPreview(plan, mcp) {
  return [
    `[AEGIS][INIT] Raiz: ${plan.projectRoot ?? '.'} | sourceRoots: ${plan.sourceRoots.join(', ')}`,
    `[AEGIS][INIT] IDE: ${plan.ide.name ?? 'não detectada'} (evidência: ${plan.ide.evidence.join('; ') || 'nenhuma'}) | adaptador: ${plan.ide.adapter ?? 'nenhum'}${plan.ide.warning ? ` | aviso: ${plan.ide.warning}` : ''}`,
    ...(plan.packageManager ? [`[AEGIS][INIT] Gerenciador de pacotes: ${plan.packageManager.name} (${plan.packageManager.source}${plan.packageManager.lockfile ? `, ${plan.packageManager.lockfile}` : ''})`] : []),
    ...(plan.warnings ?? []).map((warning) => `[AEGIS][INIT] Aviso: ${warning}`),
    ...(plan.updateRecommendations ?? []).map((rec) => `[AEGIS][INIT] Atualização recomendada: ${rec}`),
    ...formatInitMcpLines(mcp),
    '--- .harness/config/project.json ---',
    JSON.stringify(plan.projectConfig, null, 2),
    '--- ARCHITECTURE.md (rascunho factual) ---',
    plan.architectureMarkdown.trimEnd(),
  ].join('\n');
}

// Init é só via IDE: sem --yes apenas mostra o preview (ou JSON) e sai, mesmo em TTY.
// A conversa com o humano (ask-questions) é do agente; o CLI só recebe --answers.
function confirmInitProceed({ yes, emitJson, plan, preview, mcp }) {
  if (yes) return true;
  if (emitJson) {
    printJson({ ok: false, reason: 'confirmation_required', ...plan, mcp: summarizeMcpPlan(mcp) });
  } else {
    process.stderr.write(`${preview}\n[AEGIS][INIT] Confirmação necessária: revise acima e rode ${aegisCommand} init --yes (na IDE, responda às questions via --answers).\n`);
  }
  process.exitCode = 1;
  return false;
}

function planInitMcp(paths, { noMcp, explicitIde }) {
  if (noMcp) return { skipped: true, skipReason: 'no_mcp', plan: [] };
  // --ide explícito fora do MCP (none/claude/cursor) pula o MCP: quem declarou
  // a IDE não pediu configuração nas outras. Sem --ide, detecta as do MCP.
  if (explicitIde !== null && explicitIde !== undefined && !MCP_IDES.includes(explicitIde)) {
    return { skipped: true, skipReason: `ide_${explicitIde}`, plan: [] };
  }
  try {
    const ides = MCP_IDES.includes(explicitIde) ? [explicitIde] : null;
    return { skipped: false, plan: planMcpInstall({ projectRoot: paths.root, ides }) };
  } catch (error) {
    return { skipped: false, plan: [], error: error instanceof Error ? error.message : String(error) };
  }
}

function summarizeMcpPlan(mcp) {
  return {
    skipped: mcp.skipped,
    ...(mcp.skipReason ? { skipReason: mcp.skipReason } : {}),
    ...(mcp.error ? { error: mcp.error } : {}),
    plan: mcp.plan.map((step) => ({ ide: step.target.ide, path: step.target.path, action: step.action })),
  };
}

function formatInitMcpLines(mcp) {
  if (!mcp) return [];
  if (mcp.skipped) {
    return [mcp.skipReason === 'no_mcp'
      ? '[AEGIS][INIT] MCP: pulado (--no-mcp).'
      : `[AEGIS][INIT] MCP: pulado (--ide ${String(mcp.skipReason ?? '').replace(/^ide_/u, '')} sem MCP).`];
  }
  if (mcp.error) return [`[AEGIS][INIT] MCP: aviso — ${mcp.error} (init continua; corrija e rode install-mcp).`];
  if (mcp.plan.length === 0) return ['[AEGIS][INIT] MCP: nenhuma IDE detectada (OpenCode/Codex/Antigravity); nada a configurar.'];
  return mcp.plan.map((step) => `[AEGIS][INIT] MCP ${step.target.ide}: ${step.action} ${step.target.path}`);
}

async function handleInit(paths, args) {
  const { explicitProjectRoot, dryRun, yes, force, emitJson, gitHook, noAudit, noMcp, answersPath, explicitIde } = parseInitArgs(args);
  let answers = null;
  if (answersPath) {
    const readRes = readSafeJson(resolve(paths.root, answersPath), { repositoryRoot: paths.root });
    if (readRes.status !== 'OK') throw new Error(`invalid_init_answers:${readRes.status.toLowerCase()}`);
    answers = readRes.value;
  }
  const plan = analyzeProjectForInit(paths.root, { explicitProjectRoot, answers, force, explicitIde });
  const mcp = planInitMcp(paths, { noMcp, explicitIde });
  const preview = renderInitPreview(plan, mcp);

  if (dryRun) {
    if (emitJson) printJson({ ok: true, dryRun: true, ...plan, mcp: summarizeMcpPlan(mcp) });
    else process.stdout.write(`${preview}\n`);
    return;
  }
  if (!confirmInitProceed({ yes, emitJson, plan, preview, mcp })) return;

  const { created, skipped, backups } = await writeInitArtifacts(paths.root, plan, { force, gitHook });
  /** @type {any[] | null} */
  let mcpResults = null;
  if (!mcp.skipped && !mcp.error && mcp.plan.length > 0) {
    try {
      mcpResults = applyMcpPlan(mcp.plan);
    } catch (error) {
      mcp.error = error instanceof Error ? error.message : String(error);
    }
  }
  const audit = noAudit ? null : runProjectAudit({ repositoryRoot: paths.root });
  if (emitJson) {
    printJson({ ok: true, dryRun: false, created, skipped, backups, projectConfig: plan.projectConfig, audit, mcp: { ...summarizeMcpPlan(mcp), results: mcpResults } });
    return;
  }
  process.stdout.write([
    `[AEGIS][INIT] OK -> criados: ${created.length ? created.join(', ') : 'nenhum'} | preservados: ${skipped.length ? skipped.join(', ') : 'nenhum'}${backups.length ? ` | backups: ${backups.join(', ')}` : ''}`,
    ...formatProjectAuditSummary(audit),
    ...(mcpResults ? mcpResults.map((r) => `[AEGIS][INIT] MCP ${r.ide}: ${r.action} ${r.path}${r.backup ? ` (backup: ${r.backup})` : ''} — reinicie a IDE.`) : formatInitMcpLines(mcp)),
    `- Revise ARCHITECTURE.md e rode ${aegisCommand} status --audit para conferir cobertura e reexecutar a auditoria.`,
    ...(plan.ide.warning ? [`- Aviso: ${plan.ide.warning}`] : []),
  ].join('\n') + '\n');
}

async function handleClean(paths, args = []) {
  if (args.length > 0) {
    throw new Error(`unknown_argument:${args[0]}`);
  }
  try {
    removeSafePath(paths.runtimeDir, {
      repositoryRoot: paths.root,
      recursive: true,
      throwOnUnsafe: true,
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('unsafe_remove_path:')) {
      throw new Error('unsafe_runtime_symlink');
    }
    throw error;
  }
  process.stdout.write('[AEGIS] clean=PASS runtime_reset=1 product_preserved=1\n');
}

const commandHandlers = new Map([
  ['brief', (paths, rest) => handleBrief(paths, rest)],
  ['--issue', (paths, rest) => handleBrief(paths, ['--issue', ...rest])],
  ['verify-contract', (paths, rest) => handleVerifyContract(paths, rest)],
  ['apply', (paths, rest) => executeApplyCommand(paths, rest)],
  ['migrate-contract', (paths, rest) => executeMigrateContractCommand(paths, rest)],
  ['next', (paths, rest) => executeNextCommand(paths, rest)],
  ['observe', (paths, rest) => executeObserveCommand(paths, rest)],
  ['install-mcp', (paths, rest) => executeInstallMcpCommand(rest, { projectRoot: paths.root })],
  ['act', (paths, rest) => executeActCommand(paths, rest, {
    close: () => handleClose(paths, ['--json'], { emit: false }),
    start: async (demand) => (await generateBrief(paths, demand)).brief,
    recordReview: (input) => recordReviewFromProtocol(paths, input),
  })],
  ['record-review', (paths, rest) => handleRecordReview(paths, rest)],
  ['check', (paths, rest) => handleCheck(paths, rest)],
  ['verify-staged', (paths, rest) => handleVerifyStaged(paths, rest)],
  ['close', (paths, rest) => handleClose(paths, rest)],
  ['handoff', (paths, rest) => executeHandoffCommand(paths, rest)],
  ['pre-commit', (paths, rest) => handlePreCommit(paths, rest)],
  ['report', (paths, rest) => handleReport(paths, rest)],
  ['guard-path', (paths, rest) => handleGuardPath(paths, rest)],
  ['status', (paths, rest) => handleStatus(paths, rest)],
  ['doctor', (paths, rest) => handleDoctor(paths, rest)],
  ['init', (paths, rest) => handleInit(paths, rest)],
  ['clean', (paths, rest) => handleClean(paths, rest)],
]);

async function main() {
  const root = resolve(process.env['AEGIS_ROOT'] || process.cwd());
  const paths = resolveRuntimePaths(root);
  const [command, ...rest] = process.argv.slice(2);

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const handler = commandHandlers.get(command);
  if (handler) {
    await handler(paths, rest);
    return;
  }
  // Atalho de demanda só quando inequívoco: frase única com espaços.
  // Palavra única desconhecida é provavelmente comando com typo — erro
  // explícito em vez de gerar brief silencioso; use `brief "<demanda>"`.
  const isBareDemand = rest.length === 0 && /\s/u.test(command.trim());
  if (!isBareDemand) {
    throw new Error(`unknown_command:${command} — comandos: brief, observe, act, check, close, status, init, help (demanda: ${aegisCommand} brief "<demanda>")`);
  }
  await handleBrief(paths, [command]);
}

function resolveCliFailureCommand() {
  const rawCommand = process.argv[2] ?? 'cli';
  if (commandHandlers.has(rawCommand)) return rawCommand;
  return rawCommand.startsWith('-') ? 'cli' : 'brief';
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[AEGIS][ERROR] ${message}\n`);
  emitGateFailure((chunk) => process.stderr.write(chunk), {
    command: resolveCliFailureCommand(),
    gate: 'cli',
    code: message.split(':')[0] || 'CLI_ERROR',
    fixHint: message,
  });
  process.exit(1);
});
