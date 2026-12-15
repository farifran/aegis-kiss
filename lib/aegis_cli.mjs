import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { computeArchitectureDigest } from './lib/architecture_rules.mjs';
import { buildCheckReport, formatCheckReportSummary } from './lib/check_report.mjs';
import { buildDemandBrief, renderBriefMarkdown } from './lib/brief_renderer.mjs';
import {
  buildContractSealFlow,
  buildVerifyContractOutcome,
  clearContractVerificationStamp,
  extractContractRisk,
  independentReviewError,
  readSafeContractText,
  resolveGitHeadSha,
  validateContractContinuity,
  validateContractStamp,
  validateReviewStamp,
  verifyContractMarkdown,
  writeContractVerificationStamp,
  writeReviewStamp,
} from './lib/contract_verifier.mjs';
import { resolveIssueDemand } from './lib/issue_intake.mjs';
import { evaluateGuardPath } from './lib/path_guard.mjs';
import { clearCheckPassStamp, collectReviewDeltaPacket, formatCheckReport, formatProjectAuditSummary, readFreshScenarioTrace, runProductCheck, runProjectAudit, verifyStagedCheckPass, writeCheckPassStamp } from './lib/product_checker.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics, writeInitArtifacts } from './lib/project_onboarding.mjs';
import { readSafeJson, removeSafePath } from './lib/safe_fs.mjs';
import { codingAgentEnvVars } from './lib/subprocess_env.mjs';
import {
  captureDemand,
  inspectWorkspaceFreshness,
  normalizeRepoRelativePath,
  observeWorkspace,
  readCachedSkeleton,
  resolveRuntimePaths,
  writeFileAtomic,
} from './lib/workspace_observer.mjs';
import { aegisCommand } from './lib/command_name.mjs';

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function printHelp() {
  process.stdout.write([
    'Aegis KISS — Assistente Local para IDE (0 tokens no Discovery e na Verificação):',
    `  ${aegisCommand} brief "<demanda>"             Gera .harness/runtime/brief.md compacto sobre src/`,
    `  ${aegisCommand} brief --issue [id|arquivo]    Captura issue (gh ou arquivo) e gera brief.md`,
    `  ${aegisCommand} "<demanda>"                   Atalho direto para ${aegisCommand} brief "<demanda>"`,
    `  ${aegisCommand} --issue [id|arquivo]          Atalho direto para ${aegisCommand} brief --issue [ref]`,
    `  ${aegisCommand} verify-contract [caminho]     Valida caminhos, fronteira e AC-*; selo exige carimbo S4.1`,
    `  ${aegisCommand} record-review PASS|SKIP [--reviewer id --review-digest sha256]  Carimbo S4.1 (risco alto exige reviewer)`,
    `  ${aegisCommand} check [opções]                Valida fronteira, escopo, diff-guard, tsc, eslint, static_checks e testes`,
    `  ${aegisCommand} verify-staged [--json]        Confere se o index staged é exatamente o último check aprovado`,
    `  ${aegisCommand} report [--json]               Resumo auditável pós-commit (HEAD + carimbos, sem inventar números)`,
    `  ${aegisCommand} guard-path <caminho>          Retorna exit 0 só se a IA puder editar o caminho (hooks de IDE)`,
    `  ${aegisCommand} status [--audit]              Exibe estado atual + diagnósticos (com --audit, inclui auditoria somente-leitura)`,
    `  ${aegisCommand} init [opções]                 Inspeciona o repo (0 tokens) e gera project.json + ARCHITECTURE.md`,
    `  ${aegisCommand} clean                         Limpa .harness/runtime/ (preserva src/ e .harness/config/)`,
    `  ${aegisCommand} help                          Exibe esta ajuda`,
    '',
    'Opções de brief:',
    '  --json                                Também imprime o JSON estruturado do brief no stdout',
    '  --files src/a.ts,src/b.ts             Prioriza caminhos específicos no Discovery',
    '',
    'Opções de init:',
    '  --project-root <dir>                  Subdiretório do produto (ex.: src/app)',
    '  --dry-run                             Apenas exibe o plano e rascunho sem gravar arquivos',
    '  --yes                                 Confirma gravação (sem --yes, init só mostra o preview e sai)',
    '  --answers <arquivo.json>              Respostas às questions do --dry-run --json (ask-questions da IDE)',
    '  --ide <nome>                          IDE operando (opencode|antigravity|claude|cursor|none); padrão: detectar',
    '  --force                               Sobrescreve project.json e ARCHITECTURE.md existentes',
    '  --git-hook                            Instala pre-commit (verify-staged) se ainda não existir',
    '  --no-audit                            Pula a auditoria somente-leitura ao final do init --yes',
    '  --json                                Imprime plano/resultado em JSON',
    '',
    'Opções de verify-contract:',
    '  --dry-run                             Valida o rascunho sem gravar nem apagar contract-verified.json',
    '  --json                                Imprime resultado estruturado em JSON no stdout (mantém exit 0/1)',
    '',
    'Opções de check / guard-path:',
    '  --json                                Imprime resultado estruturado em JSON no stdout (mantém exit 0/1)',
    '  --allow src/a.ts src/b.ts             Modo rápido (bug trivial) sem exigir contract.md (espaço, vírgula ou repetição)',
    '  --allow-outside arquivo               Exceção humana explícita fora de src/ (somente no check)',
    '  --skip-diff                           Pula checagem de escopo git e diff-guard no check',
    '  --targeted                            Só testes afetados pelo diff; declara pulados e não grava carimbo',
  ].join('\n') + '\n');
}

function readBriefMeta(paths) {
  const readRes = readSafeJson(paths.briefMetaPath, { repositoryRoot: paths.root });
  return readRes.status === 'OK' ? readRes.value : null;
}

function parseBriefArgs(args) {
  let useIssue = false;
  let emitJson = false;
  const explicitFiles = [];
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--issue') {
      useIssue = true;
    } else if (arg === '--json') {
      emitJson = true;
    } else if (arg === '--files') {
      const next = args[i + 1];
      if (!next) throw new Error('missing_files_argument');
      explicitFiles.push(...next.split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown_flag:${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { useIssue, emitJson, explicitFiles, positional };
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

async function handleBrief(paths, args) {
  const { useIssue, emitJson, explicitFiles, positional } = parseBriefArgs(args);
  const previousMeta = readBriefMeta(paths);
  const { demandText, maxBytes, sourceRef } = await resolveBriefDemand(paths, previousMeta, { useIssue, positional });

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
  brief.reviewDelta = collectReviewDeltaPacket({ repositoryRoot: paths.root, baseCommitSha: previousMeta?.baseCommitSha ?? null });
  const markdown = renderBriefMarkdown(brief);
  const baseCommitSha = resolveGitHeadSha(paths.root);

  const writeOpts = { repositoryRoot: paths.root };
  await Promise.all([
    writeFileAtomic(paths.briefMdPath, markdown, writeOpts),
    writeFileAtomic(paths.briefMetaPath, `${JSON.stringify({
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
    }, null, 2)}\n`, writeOpts),
    writeFileAtomic(paths.skeletonJsonPath, `${JSON.stringify({
      sourceSnapshotDigest: brief.sourceSnapshotDigest,
      workspaceSkeleton: workspaceObservation.workspaceSkeleton,
    })}\n`, writeOpts),
  ]);

  if (emitJson) {
    printJson(brief);
    return;
  }
  process.stdout.write(formatBriefSummary(brief, markdown));
}

function detectCodingAgentEnv(env = process.env) {
  return codingAgentEnvVars.find((name) => {
    const val = env?.[name];
    return typeof val === 'string' && val.trim().length > 0 && val.trim() !== '0' && val.trim().toLowerCase() !== 'false';
  }) ?? null;
}

function parseVerifyContractArgs(args) {
  let dryRun = false;
  let emitJson = false;
  let rawPath = null;
  for (const arg of args) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      emitJson = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown_flag:${arg}`);
    } else if (!rawPath) {
      rawPath = arg;
    } else {
      throw new Error('invalid_verify_contract_arity');
    }
  }
  return { dryRun, emitJson, rawPath };
}

function resolveVerifyTargetPath(paths, rawPath) {
  if (!rawPath) return paths.contractMdPath;
  const relContract = normalizeRepoRelativePath(paths.root, rawPath);
  if (!relContract) throw new Error(`invalid_contract_path:${rawPath}`);
  return resolve(paths.root, relContract);
}

function formatVerifyPassOutput(result, dryRun) {
  const sizeEntries = result.authorizedPaths.slice(0, 20).map((p) => {
    const cnt = result.authorizedPathLineCounts?.[p];
    return Number.isInteger(cnt) ? `\`${p}\` (${cnt}L)` : `\`${p}\` [novo]`;
  });
  const sizeOverflow = result.authorizedPaths.length > 20 ? ` (+${result.authorizedPaths.length - 20})` : '';
  const lines = [
    `[AEGIS][CONTRACT] PASS${dryRun ? ' [DRY-RUN]' : ''} (${result.scenarioCount} cenários, ${result.authorizedPaths.length} arquivo(s) autorizado(s), risco: ${result.risk === 'high' ? 'alto' : 'normal'}, workspace: ${result.workspaceFreshness})`,
  ];
  if (sizeEntries.length > 0) lines.push(`- Arquivos: ${sizeEntries.join(', ')}${sizeOverflow}`);
  for (const w of result.warnings) lines.push(`- AVISO: ${w}`);
  return `${lines.join('\n')}\n`;
}

function applyHeadMismatchCheck(result, { dryRun, isActiveContract, meta, currentHead }) {
  if (dryRun || !isActiveContract || !meta?.baseCommitSha || meta.baseCommitSha === currentHead) return;
  result.errors.push(
    `HEAD atual (${currentHead ?? 'ausente'}) difere do commit base do último brief (${meta.baseCommitSha}); rode ${aegisCommand} brief novamente antes de validar o contrato.`,
  );
  result.failureCode ??= 'CONTRACT_HEAD_MISMATCH';
  result.ok = false;
}

function applyReviewGateCheck(result, { dryRun, isActiveContract, paths }) {
  if (dryRun || !isActiveContract || !result.ok) return;
  const reviewCheck = validateReviewStamp({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    stampPath: paths.reviewStampPath,
  });
  if (reviewCheck.ok) return;
  result.errors.push(reviewCheck.reason);
  result.failureCode ??= 'CONTRACT_REVIEW_REQUIRED';
  result.ok = false;
}

function applyContinuityCheck(result, { paths, baseCommitSha }) {
  const errors = validateContractContinuity({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    stampPath: paths.contractVerifiedPath,
    baseCommitSha,
  });
  if (errors.length === 0) return;
  result.errors.push(...errors);
  result.failureCode ??= 'CONTRACT_CONTINUITY_FAILED';
  result.ok = false;
  result.preserveStamp = true;
}

function emitVerifyContractFailure(paths, result, { dryRun, isActiveContract, emitJson = false }) {
  if (!dryRun && isActiveContract && !result.preserveStamp) {
    clearContractVerificationStamp(paths.contractVerifiedPath, { repositoryRoot: paths.root });
  }
  const outcome = buildVerifyContractOutcome({ result, dryRun });
  if (emitJson) {
    printJson(outcome);
  } else {
    const lines = [
      `[AEGIS][CONTRACT] FAIL${dryRun ? ' [DRY-RUN]' : ''} (${outcome.errors.length} erro(s))`,
      ...outcome.errors.map((e) => `- ${e}`),
      ...outcome.warnings.map((w) => `- AVISO: ${w}`),
    ];
    if (outcome.fixHint) lines.push(`  Ação [${outcome.code}]: ${outcome.fixHint}`);
    process.stderr.write(`${lines.join('\n')}\n`);
  }
  process.exitCode = 1;
}

function checkHumanSealBlock(dryRun, isActiveContract, emitJson = false) {
  if (dryRun || !isActiveContract) return false;
  const agentEnv = detectCodingAgentEnv(process.env);
  if (!agentEnv) return false;
  const outcome = buildVerifyContractOutcome({
    dryRun,
    code: 'HUMAN_SEAL_REQUIRED',
    result: {
      ok: false,
      errors: [`Aprovação humana obrigatória: sessão de agente detectada (${agentEnv}); a IA só pode validar rascunhos com ${buildContractSealFlow()}.`],
      warnings: [],
      authorizedPaths: [],
      scenarioCount: 0,
      risk: null,
      workspaceFreshness: null,
    },
  });
  if (emitJson) {
    printJson(outcome);
  } else {
    process.stderr.write(
      `[AEGIS][CONTRACT] FAIL (1 erro(s))\n- ${outcome.errors[0]}\n  Ação [${outcome.code}]: ${outcome.fixHint}\n`,
    );
  }
  process.exitCode = 1;
  return true;
}

async function finalizeVerifyPass({ paths, result, meta, currentHead, dryRun, isActiveContract, emitJson = false }) {
  if (!dryRun && isActiveContract) {
    await writeContractVerificationStamp({
      stampPath: paths.contractVerifiedPath,
      contractText: result.contractText ?? '',
      sourceRoots: result.sourceRoots ?? [],
      authorizedPaths: result.authorizedPaths,
      baseCommitSha: meta?.baseCommitSha ?? currentHead,
      repositoryRoot: paths.root,
    });
  }
  if (emitJson) {
    printJson(buildVerifyContractOutcome({ result, dryRun }));
    return;
  }
  process.stdout.write(formatVerifyPassOutput(result, dryRun));
}

async function handleVerifyContract(paths, args) {
  const { dryRun, emitJson, rawPath } = parseVerifyContractArgs(args);
  const targetPath = resolveVerifyTargetPath(paths, rawPath);
  const isActiveContract = targetPath === paths.contractMdPath;
  if (checkHumanSealBlock(dryRun, isActiveContract, emitJson)) return;

  const meta = readBriefMeta(paths);
  const result = verifyContractMarkdown({
    repositoryRoot: paths.root,
    contractPath: targetPath,
    expectedSnapshotDigest: meta?.sourceSnapshotDigest ?? null,
  });
  const currentHead = resolveGitHeadSha(paths.root);
  applyHeadMismatchCheck(result, { dryRun, isActiveContract, meta, currentHead });
  if (isActiveContract) applyContinuityCheck(result, { paths, baseCommitSha: meta?.baseCommitSha ?? currentHead });
  applyReviewGateCheck(result, { dryRun, isActiveContract, paths });

  if (!result.ok) {
    emitVerifyContractFailure(paths, result, { dryRun, isActiveContract, emitJson });
    return;
  }
  await finalizeVerifyPass({ paths, result, meta, currentHead, dryRun, isActiveContract, emitJson });
}

function parseRecordReviewArgs(args) {
  let verdict = null;
  let reviewerId = null;
  let reviewDigest = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--reviewer' || arg === '--review-digest') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
      if (arg === '--reviewer') reviewerId = next; else reviewDigest = next;
      i += 1;
    } else if (arg.startsWith('--')) throw new Error(`unknown_flag:${arg}`);
    else if (verdict !== null) throw new Error(`invalid_record_review_arity — uso: ${aegisCommand} record-review PASS|SKIP`);
    else verdict = arg;
  }
  if (verdict !== 'PASS' && verdict !== 'SKIP') throw new Error(`invalid_review_verdict — uso: ${aegisCommand} record-review PASS|SKIP`);
  return { verdict, reviewerId, reviewDigest };
}

function emitReviewFailure(errors) {
  process.stderr.write([`[AEGIS][REVIEW] FAIL (${errors.length} erro(s))`, ...errors.map((e) => `- ${e}`)].join('\n') + '\n');
  process.exitCode = 1;
}

async function handleRecordReview(paths, args) {
  const { verdict, reviewerId, reviewDigest } = parseRecordReviewArgs(args);
  if (verdict === 'SKIP') {
    const agentEnv = detectCodingAgentEnv(process.env);
    if (agentEnv) {
      process.stderr.write(
        `[AEGIS][REVIEW] FAIL (1 erro(s))\n- Registro SKIP exclusivo do humano no terminal: sessão de agente detectada (${agentEnv}); peça ao humano rodar ${aegisCommand} record-review SKIP ou registre o PASS da auditoria S4.1.\n`,
      );
      process.exitCode = 1;
      return;
    }
  }
  const meta = readBriefMeta(paths);
  const result = verifyContractMarkdown({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    expectedSnapshotDigest: meta?.sourceSnapshotDigest ?? null,
  });
  applyContinuityCheck(result, { paths, baseCommitSha: meta?.baseCommitSha ?? resolveGitHeadSha(paths.root) });
  const gateError = independentReviewError({ repositoryRoot: paths.root, risk: result.risk, verdict, reviewerId, reviewDigest });
  if (gateError) result.errors.push(gateError);
  if (result.errors.length > 0) { emitReviewFailure(result.errors); return; }
  await writeReviewStamp({
    stampPath: paths.reviewStampPath,
    contractText: result.contractText ?? '',
    verdict,
    reviewerId,
    reviewDigest,
    repositoryRoot: paths.root,
  });
  process.stdout.write(verdict === 'PASS'
    ? '[AEGIS][REVIEW] PASS (carimbo S4.1 gravado em .harness/runtime/contract-review.json)\n'
    : '[AEGIS][REVIEW] SKIP (humano assumiu o pulo da auditoria S4.1; carimbo gravado em .harness/runtime/contract-review.json)\n');
}

function parseCheckArgs(args) {
  let skipDiff = false;
  let targeted = false;
  let emitJson = false;
  const allowPaths = [];
  const allowOutsidePaths = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--skip-diff') {
      skipDiff = true;
    } else if (arg === '--targeted') {
      targeted = true;
    } else if (arg === '--json') {
      emitJson = true;
    } else if (arg === '--allow' || arg === '--allow-outside') {
      const target = arg === '--allow' ? allowPaths : allowOutsidePaths;
      let consumed = 0;
      while (args[i + 1 + consumed] && !args[i + 1 + consumed].startsWith('-')) {
        target.push(...args[i + 1 + consumed].split(',').map((s) => s.trim()).filter(Boolean));
        consumed += 1;
      }
      if (consumed === 0) throw new Error(`missing_argument_for:${arg}`);
      i += consumed;
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  return { skipDiff, targeted, emitJson, allowPaths, allowOutsidePaths };
}

async function handleCheck(paths, args) {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write([
      `Uso: ${aegisCommand} check [--json] [--skip-diff] [--targeted] [--allow <arquivos>] [--allow-outside <arquivos>]`,
      '  --allow src/a.ts src/b.ts   Modo rápido sem contract.md (espaço, vírgula ou repetição da flag)',
      '  --allow-outside arquivo     Exceção humana explícita fora de src/',
      '  --skip-diff                 Pula checagem de escopo git e diff-guard',
      '  --targeted                  Só testes afetados pelo diff (declara pulados; não grava carimbo)',
      '  --json                      Resultado estruturado em JSON',
    ].join('\n') + '\n');
    return;
  }
  const { skipDiff, targeted, emitJson, allowPaths, allowOutsidePaths } = parseCheckArgs(args);
  const report = runProductCheck({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    skipDiff,
    allowPaths,
    allowOutsidePaths,
    targeted,
  });
  const isStrictContractCheck = !skipDiff && !targeted && allowPaths.length === 0 && allowOutsidePaths.length === 0;
  if (isStrictContractCheck) {
    if (report.ok) {
      await writeCheckPassStamp({
        repositoryRoot: paths.root,
        contractPath: paths.contractMdPath,
        contractVerifiedPath: paths.contractVerifiedPath,
        stampPath: paths.lastCheckPath,
        scenarioTrace: report.scenarioTrace,
      });
    } else {
      clearCheckPassStamp(paths.lastCheckPath, { repositoryRoot: paths.root });
    }
  }
  if (emitJson) {
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  const formatted = formatCheckReport(report);
  if (report.ok) {
    process.stdout.write(formatted);
  } else {
    process.stderr.write(formatted);
    process.exitCode = 1;
  }
}

function handleVerifyStaged(paths, args) {
  if (args.some((arg) => arg !== '--json')) throw new Error(`unknown_argument:${args.find((arg) => arg !== '--json')}`);
  const result = verifyStagedCheckPass({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    stampPath: paths.lastCheckPath,
  });
  if (args.includes('--json')) printJson(result);
  else if (result.ok) process.stdout.write(`[AEGIS][STAGED] PASS — ${result.reason}\n`);
  else process.stderr.write(`[AEGIS][STAGED] FAIL [${result.code}] — ${result.reason}\n  Ação: ${result.fixHint}\n`);
  if (!result.ok) process.exitCode = 1;
}

function handleReport(paths, args) {
  if (args.some((arg) => arg !== '--json')) throw new Error(`unknown_argument:${args.find((arg) => arg !== '--json')}`);
  const report = buildCheckReport({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    lastCheckPath: paths.lastCheckPath,
    reviewStampPath: paths.reviewStampPath,
  });
  if (args.includes('--json')) printJson(report);
  else process.stdout.write(formatCheckReportSummary(report));
}

function parseGuardPathArgs(args) {
  const allowPaths = [];
  let targetPath = null;
  let emitJson = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      emitJson = true;
    } else if (arg === '--allow') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error('missing_argument_for:--allow');
      allowPaths.push(...next.split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown_flag:${arg}`);
    } else if (!targetPath) {
      targetPath = arg;
    } else {
      throw new Error(`unexpected_argument:${arg}`);
    }
  }
  if (!targetPath) throw new Error('missing_target_path');
  return { allowPaths, targetPath, emitJson };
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
    printJson(decision);
    if (!decision.allowed) process.exitCode = 1;
    return;
  }
  if (decision.allowed) {
    process.stdout.write(`[AEGIS][GUARD] ALLOW ${decision.path}\n`);
    return;
  }
  const codeTag = decision.code ? ` [${decision.code}]` : '';
  const hintSuffix = decision.fixHint ? ` | Ação: ${decision.fixHint}` : '';
  process.stderr.write(`[AEGIS][GUARD] DENY${codeTag} ${decision.path} — ${decision.reason}${hintSuffix}\n`);
  process.exitCode = 1;
}

function resolveStatusLabel(hasContract, contractVerified, hasBrief) {
  if (hasContract) return contractVerified ? 'CONTRACT_VERIFIED' : 'CONTRACT_PRESENT';
  return hasBrief ? 'BRIEF_READY' : 'IDLE';
}

function parseStatusArgs(args) {
  let runAudit = false;
  for (const arg of args) {
    if (arg === '--audit') runAudit = true;
    else throw new Error(`unknown_flag:${arg}`);
  }
  return { runAudit };
}

function readStatusContractState(paths) {
  const contractRead = readSafeContractText(paths.contractMdPath, { repositoryRoot: paths.root });
  if (contractRead.status !== 'OK') {
    return { hasContract: false, contractVerified: false, risk: null, scenarioTrace: null };
  }
  const stampCheck = validateContractStamp({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    stampPath: paths.contractVerifiedPath,
  });
  const scenarioTrace = readFreshScenarioTrace({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    stampPath: paths.lastCheckPath,
  });
  return {
    hasContract: true,
    contractVerified: stampCheck.ok,
    risk: extractContractRisk(contractRead.text).risk,
    scenarioTrace,
  };
}

function handleStatus(paths, args = []) {
  const { runAudit } = parseStatusArgs(args);
  const meta = readBriefMeta(paths);
  const hasBrief = existsSync(paths.briefMdPath);
  const contract = readStatusContractState(paths);
  const freshness = inspectWorkspaceFreshness(paths.root, meta?.sourceSnapshotDigest ?? null);
  printJson({
    status: resolveStatusLabel(contract.hasContract, contract.contractVerified, hasBrief),
    briefPath: hasBrief ? '.harness/runtime/brief.md' : null,
    contractPath: contract.hasContract ? '.harness/runtime/contract.md' : null,
    contractVerified: contract.contractVerified,
    risk: contract.risk,
    architectureDigest: computeArchitectureDigest(paths.root),
    scenarioTrace: contract.scenarioTrace,
    workspaceFreshness: freshness.workspaceFreshness,
    observedTextFileCount: meta?.observedTextFileCount ?? null,
    diagnostics: inspectHarnessDiagnostics(paths.root),
    reviewDelta: collectReviewDeltaPacket({ repositoryRoot: paths.root, baseCommitSha: meta?.baseCommitSha ?? null }),
    ...(runAudit ? { audit: runProjectAudit({ repositoryRoot: paths.root }) } : {}),
  });
}

function parseInitArgs(args) {
  let explicitProjectRoot = null;
  let answersPath = null;
  let explicitIde = null;
  const flags = { dryRun: false, yes: false, force: false, emitJson: false, gitHook: false, noAudit: false };
  const flagByArg = {
    '--dry-run': 'dryRun',
    '--git-hook': 'gitHook',
    '--yes': 'yes',
    '-y': 'yes',
    '--force': 'force',
    '--json': 'emitJson',
    '--no-audit': 'noAudit',
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (flagByArg[arg]) flags[flagByArg[arg]] = true;
    else if (arg === '--answers' || arg === '--ide' || arg === '--project-root') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
      if (arg === '--answers') answersPath = next;
      else if (arg === '--ide') explicitIde = next;
      else explicitProjectRoot = next;
      i += 1;
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  return { explicitProjectRoot, ...flags, answersPath, explicitIde };
}

function renderInitPreview(plan) {
  return [
    `[AEGIS][INIT] Raiz: ${plan.projectRoot ?? '.'} | sourceRoots: ${plan.sourceRoots.join(', ')}`,
    `[AEGIS][INIT] IDE: ${plan.ide.name ?? 'não detectada'} (evidência: ${plan.ide.evidence.join('; ') || 'nenhuma'}) | adaptador: ${plan.ide.adapter ?? 'nenhum'}${plan.ide.warning ? ` | aviso: ${plan.ide.warning}` : ''}`,
    ...(plan.updateRecommendations ?? []).map((rec) => `[AEGIS][INIT] Atualização recomendada: ${rec}`),
    '--- .harness/config/project.json ---',
    JSON.stringify(plan.projectConfig, null, 2),
    '--- ARCHITECTURE.md (rascunho factual) ---',
    plan.architectureMarkdown.trimEnd(),
  ].join('\n');
}

// Init é só via IDE: sem --yes apenas mostra o preview (ou JSON) e sai, mesmo em TTY.
// A conversa com o humano (ask-questions) é do agente; o CLI só recebe --answers.
function confirmInitProceed({ yes, emitJson, plan, preview }) {
  if (yes) return true;
  if (emitJson) {
    printJson({ ok: false, reason: 'confirmation_required', ...plan });
  } else {
    process.stderr.write(`${preview}\n[AEGIS][INIT] Confirmação necessária: revise acima e rode ${aegisCommand} init --yes (na IDE, responda às questions via --answers).\n`);
  }
  process.exitCode = 1;
  return false;
}

async function handleInit(paths, args) {
  const { explicitProjectRoot, dryRun, yes, force, emitJson, gitHook, noAudit, answersPath, explicitIde } = parseInitArgs(args);
  let answers = null;
  if (answersPath) {
    const readRes = readSafeJson(resolve(paths.root, answersPath));
    if (readRes.status !== 'OK') throw new Error(`invalid_init_answers:${readRes.status.toLowerCase()}`);
    answers = readRes.value;
  }
  const plan = analyzeProjectForInit(paths.root, { explicitProjectRoot, answers, force, explicitIde });
  const preview = renderInitPreview(plan);

  if (dryRun) {
    if (emitJson) printJson({ ok: true, dryRun: true, ...plan });
    else process.stdout.write(`${preview}\n`);
    return;
  }
  if (!confirmInitProceed({ yes, emitJson, plan, preview })) return;

  const { created, skipped } = await writeInitArtifacts(paths.root, plan, { force, gitHook });
  const audit = noAudit ? null : runProjectAudit({ repositoryRoot: paths.root });
  if (emitJson) {
    printJson({ ok: true, dryRun: false, created, skipped, projectConfig: plan.projectConfig, audit });
    return;
  }
  process.stdout.write([
    `[AEGIS][INIT] OK -> criados: ${created.length ? created.join(', ') : 'nenhum'} | preservados: ${skipped.length ? skipped.join(', ') : 'nenhum'}`,
    ...formatProjectAuditSummary(audit),
    `- Revise ARCHITECTURE.md e rode ${aegisCommand} status --audit para conferir cobertura e reexecutar a auditoria.`,
    ...(plan.ide.warning ? [`- Aviso: ${plan.ide.warning}`] : []),
  ].join('\n') + '\n');
}

async function handleClean(paths) {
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
  ['record-review', (paths, rest) => handleRecordReview(paths, rest)],
  ['check', (paths, rest) => handleCheck(paths, rest)],
  ['verify-staged', (paths, rest) => handleVerifyStaged(paths, rest)],
  ['report', (paths, rest) => handleReport(paths, rest)],
  ['guard-path', (paths, rest) => handleGuardPath(paths, rest)],
  ['status', (paths, rest) => handleStatus(paths, rest)],
  ['init', (paths, rest) => handleInit(paths, rest)],
  ['clean', (paths) => handleClean(paths)],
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
  if (command.startsWith('--')) {
    throw new Error(`unknown_command:${command}`);
  }
  await handleBrief(paths, [command, ...rest]);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[AEGIS][ERROR] ${message}\n`);
  process.exit(1);
});
