import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { buildDemandBrief, renderBriefMarkdown } from './lib/brief_renderer.mjs';
import {
  formatContractReviewReport,
  isContractReviewedForCycle,
  runContractReview,
} from './lib/contract_reviewer.mjs';
import {
  clearContractVerificationStamp,
  readSafeContractText,
  resolveGitHeadSha,
  validateContractStamp,
  verifyContractMarkdown,
  writeContractVerificationStamp,
} from './lib/contract_verifier.mjs';
import { resolveIssueDemand } from './lib/issue_intake.mjs';
import { evaluateGuardPath, normalizeRepoRelativePath } from './lib/path_guard.mjs';
import { clearCheckPassStamp, formatCheckReport, runProductCheck, writeCheckPassStamp } from './lib/product_checker.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics, writeInitArtifacts } from './lib/project_onboarding.mjs';
import {
  captureDemand,
  inspectWorkspaceFreshness,
  loadProjectConfig,
  observeWorkspace,
  readCachedSkeleton,
  resolveRuntimePaths,
  writeFileAtomic,
} from './lib/workspace_observer.mjs';

function printHelp() {
  process.stdout.write([
    'Aegis KISS — Assistente Local para IDE (0 tokens no Discovery e na Verificação):',
    '  ./aegis brief "<demanda>"             Gera .harness/runtime/brief.md compacto sobre src/',
    '  ./aegis brief --issue [id|arquivo]    Captura issue (gh ou arquivo) e gera brief.md',
    '  ./aegis "<demanda>"                   Atalho direto para ./aegis brief "<demanda>"',
    '  ./aegis --issue [id|arquivo]          Atalho direto para ./aegis brief --issue [ref]',
    '  ./aegis verify-contract [caminho]     Valida caminhos, linhas, fronteira, AC-* e grava selo',
    '  ./aegis review-contract [opções]      Audita contract.md com 3 revisores paralelos (S4 / Caminho A)',
    '  ./aegis check [opções]                Valida fronteira, escopo, diff-guard, tsc, eslint, static_checks e testes',
    '  ./aegis guard-path <caminho>          Retorna exit 0 só se a IA puder editar o caminho (hooks de IDE)',
    '  ./aegis status                        Exibe estado atual + diagnósticos de cobertura e pré-voo',
    '  ./aegis init [opções]                 Inspeciona o repo (0 tokens) e gera project.json + ARCHITECTURE.md',
    '  ./aegis clean                         Limpa .harness/runtime/ (preserva src/ e .harness/config/)',
    '  ./aegis help                          Exibe esta ajuda',
    '',
    'Opções de brief:',
    '  --json                                Também imprime o JSON estruturado do brief no stdout',
    '  --files src/a.ts,src/b.ts             Prioriza caminhos específicos no Discovery',
    '',
    'Opções de init:',
    '  --project-root <dir>                  Subdiretório do produto (ex.: src/app)',
    '  --dry-run                             Apenas exibe o plano e rascunho sem gravar arquivos',
    '  --yes                                 Confirma gravação sem prompt interativo',
    '  --force                               Sobrescreve project.json e ARCHITECTURE.md existentes',
    '  --json                                Imprime plano/resultado em JSON',
    '',
    'Opções de verify-contract:',
    '  --dry-run                             Valida o rascunho sem gravar nem apagar contract-verified.json',
    '  --skip-review                         Pula revisão automática (contractReview) no --dry-run',
    '',
    'Opções de review-contract:',
    '  --json                                Imprime resultado estruturado em JSON no stdout',
    '  --force                               Ignora cache de digest (contract-reviewed.json) e reexecuta',
    '',
    'Opções de check / guard-path:',
    '  --json                                Imprime resultado estruturado em JSON no stdout (mantém exit 0/1)',
    '  --allow src/a.ts,src/b.ts             Modo rápido (bug trivial) sem exigir contract.md',
    '  --allow-outside arquivo               Exceção humana explícita fora de src/ (somente no check)',
    '  --skip-diff                           Pula checagem de escopo git e diff-guard no check',
  ].join('\n') + '\n');
}

function readBriefMeta(paths) {
  if (!existsSync(paths.briefMetaPath)) return null;
  try {
    return JSON.parse(readFileSync(paths.briefMetaPath, 'utf8'));
  } catch {
    return null;
  }
}

async function handleBrief(paths, args) {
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

  let demandText;
  let maxBytes;
  let sourceRef = null;

  const previousMeta = readBriefMeta(paths);
  if (useIssue) {
    const resolved = await resolveIssueDemand(positional, { repositoryRoot: paths.root });
    demandText = resolved.demandText;
    maxBytes = resolved.maxBytes;
    sourceRef = resolved.issueRef;
  } else if (positional.length === 0 && typeof previousMeta?.intent === 'string' && previousMeta.intent.trim().length > 0) {
    demandText = previousMeta.intent;
    sourceRef = previousMeta.sourceRef ?? null;
  } else {
    demandText = positional[0];
    if (positional.length !== 1) throw new Error('invalid_demand_arity — uso: ./aegis brief "<demanda>"');
  }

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
    sourceRef,
  });
  const markdown = renderBriefMarkdown(brief);
  const baseCommitSha = resolveGitHeadSha(paths.root);

  await Promise.all([
    writeFileAtomic(paths.briefMdPath, markdown),
    writeFileAtomic(paths.briefMetaPath, `${JSON.stringify({
      schema: 'aegis.brief_meta.v1',
      intent,
      baseCommitSha,
      sourceSnapshotDigest: brief.sourceSnapshotDigest,
      sourceRef: brief.sourceRef,
      excerptedPaths: brief.coverage.excerptedPaths,
      observedTextFileCount: brief.coverage.observedTextFileCount,
      briefBytes: markdown.length,
    }, null, 2)}\n`),
    writeFileAtomic(paths.skeletonJsonPath, `${JSON.stringify({
      sourceSnapshotDigest: brief.sourceSnapshotDigest,
      workspaceSkeleton: workspaceObservation.workspaceSkeleton,
    })}\n`),
  ]);

  if (emitJson) {
    process.stdout.write(`${JSON.stringify(brief, null, 2)}\n`);
  } else {
    const dirty = brief.dirtyOutsideProduct ?? [];
    const dirtyShown = dirty.slice(0, 6).join(', ') + (dirty.length > 6 ? ` (+${dirty.length - 6})` : '');
    process.stdout.write([
      `[AEGIS][BRIEF] OK -> .harness/runtime/brief.md (${markdown.length} bytes)`,
      `- ${brief.coverage.discoveryRoot}/ snapshot: ${brief.sourceSnapshotDigest.slice(0, 12)} (${brief.coverage.observedTextFileCount} arquivos, ${brief.coverage.excerptedPaths.length} no brief)`,
      `- símbolos AST: ${brief.skeletonSymbols.length}${brief.topography ? ` · mapa topográfico: ${Object.keys(brief.topography).length} arquivos` : ''}`,
      ...(dirty.length > 0 ? [`- AVISO: working tree tem alterações fora da fronteira (${dirtyShown}) — commite ou faça stash antes de selar para evitar fail-fast no ./aegis check.`] : []),
    ].join('\n') + '\n');
  }
}

const codingAgentEnvVars = [
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'CURSOR_AGENT',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'AI_AGENT',
  'OPENCODE',
  'GEMINI_CLI',
  'CLINE_ACTIVE',
  'WINDSURF_AGENT',
  'AIDER_MODEL',
];

function detectCodingAgentEnv(env = process.env) {
  return codingAgentEnvVars.find((name) => {
    const val = env?.[name];
    return typeof val === 'string' && val.trim().length > 0 && val.trim() !== '0' && val.trim().toLowerCase() !== 'false';
  }) ?? null;
}

async function handleVerifyContract(paths, args) {
  let dryRun = false;
  let skipReview = false;
  let rawPath = null;
  for (const arg of args) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--skip-review') {
      skipReview = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown_flag:${arg}`);
    } else if (!rawPath) {
      rawPath = arg;
    } else {
      throw new Error('invalid_verify_contract_arity');
    }
  }
  let targetPath = paths.contractMdPath;
  if (rawPath) {
    const relContract = normalizeRepoRelativePath(paths.root, rawPath);
    if (!relContract) throw new Error(`invalid_contract_path:${rawPath}`);
    targetPath = resolve(paths.root, relContract);
  }
  const isActiveContract = targetPath === paths.contractMdPath;
  const agentEnv = !dryRun && isActiveContract ? detectCodingAgentEnv(process.env) : null;
  if (agentEnv) {
    process.stderr.write(
      `[AEGIS][CONTRACT] FAIL (1 erro(s))\n- Aprovação humana obrigatória: sessão de agente detectada (${agentEnv}); a IA só pode validar rascunhos com ./aegis verify-contract --dry-run. Peça ao humano para rodar ./aegis verify-contract no terminal.\n`,
    );
    process.exitCode = 1;
    return;
  }
  const meta = readBriefMeta(paths);
  const result = verifyContractMarkdown({
    repositoryRoot: paths.root,
    contractPath: targetPath,
    expectedSnapshotDigest: meta?.sourceSnapshotDigest ?? null,
  });

  const currentHead = resolveGitHeadSha(paths.root);
  if (!dryRun && isActiveContract && meta?.baseCommitSha && meta.baseCommitSha !== currentHead) {
    result.errors.push(
      `HEAD atual (${currentHead ?? 'ausente'}) difere do commit base do último brief (${meta.baseCommitSha}); rode ./aegis brief novamente antes de validar o contrato.`,
    );
    result.ok = false;
  }

  if (result.ok) {
    if (!dryRun && isActiveContract) {
      await writeContractVerificationStamp({
        stampPath: paths.contractVerifiedPath,
        contractText: result.contractText ?? '',
        sourceRoots: result.sourceRoots ?? [],
        authorizedPaths: result.authorizedPaths,
        baseCommitSha: meta?.baseCommitSha ?? currentHead,
      });
    }
    const sizeEntries = result.authorizedPaths.slice(0, 20).map((p) => {
      const cnt = result.authorizedPathLineCounts?.[p];
      return Number.isInteger(cnt) ? `\`${p}\` (${cnt}L)` : `\`${p}\` [novo]`;
    });
    const sizeOverflow = result.authorizedPaths.length > 20 ? ` (+${result.authorizedPaths.length - 20})` : '';
    process.stdout.write([
      `[AEGIS][CONTRACT] PASS${dryRun ? ' [DRY-RUN]' : ''} (${result.scenarioCount} cenários, ${result.authorizedPaths.length} arquivo(s) autorizado(s), workspace: ${result.workspaceFreshness})`,
      ...(sizeEntries.length > 0 ? [`- Arquivos: ${sizeEntries.join(', ')}${sizeOverflow}`] : []),
      ...result.warnings.map((w) => `- AVISO: ${w}`),
      ...(!dryRun && isActiveContract ? ['- Dica: rode /compact no chat (ou abra nova conversa) antes de implementar se a conversa estiver longa.'] : []),
    ].join('\n') + '\n');
    if (dryRun && isActiveContract && !skipReview) {
      const reviewCfg = loadProjectConfig(paths.root).contractReview;
      if (reviewCfg?.enabled && reviewCfg.autoOnDryRun) {
        const review = await runContractReview({
          repositoryRoot: paths.root,
          contractPath: targetPath,
          briefPath: paths.briefMdPath,
          briefMetaPath: paths.briefMetaPath,
          stampPath: paths.contractReviewedPath,
          auto: true,
        });
        process.stdout.write(formatContractReviewReport(review));
      }
    }
    return;
  }

  if (!dryRun && isActiveContract) {
    clearContractVerificationStamp(paths.contractVerifiedPath);
  }
  process.stderr.write([
    `[AEGIS][CONTRACT] FAIL${dryRun ? ' [DRY-RUN]' : ''} (${result.errors.length} erro(s))`,
    ...result.errors.map((e) => `- ${e}`),
    ...result.warnings.map((w) => `- AVISO: ${w}`),
  ].join('\n') + '\n');
  process.exitCode = 1;
}

async function handleCheck(paths, args) {
  let skipDiff = false;
  let emitJson = false;
  const allowPaths = [];
  const allowOutsidePaths = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--skip-diff') {
      skipDiff = true;
    } else if (arg === '--json') {
      emitJson = true;
    } else if (arg === '--allow' || arg === '--allow-outside') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
      const target = arg === '--allow' ? allowPaths : allowOutsidePaths;
      target.push(...next.split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  const report = runProductCheck({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    skipDiff,
    allowPaths,
    allowOutsidePaths,
  });
  const isStrictContractCheck = !skipDiff && allowPaths.length === 0 && allowOutsidePaths.length === 0;
  if (isStrictContractCheck) {
    if (report.ok) {
      await writeCheckPassStamp({
        repositoryRoot: paths.root,
        contractPath: paths.contractMdPath,
        contractVerifiedPath: paths.contractVerifiedPath,
        stampPath: paths.lastCheckPath,
      });
    } else {
      clearCheckPassStamp(paths.lastCheckPath);
    }
  }
  if (emitJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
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

function handleGuardPath(paths, args) {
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
  const decision = evaluateGuardPath({
    repositoryRoot: paths.root,
    targetPath,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    allowPaths,
  });
  if (emitJson) {
    process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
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

async function handleReviewContract(paths, args) {
  let emitJson = false;
  let force = false;
  for (const arg of args) {
    if (arg === '--json') emitJson = true;
    else if (arg === '--force') force = true;
    else throw new Error(`unknown_argument:${arg}`);
  }
  const result = await runContractReview({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    briefPath: paths.briefMdPath,
    stampPath: paths.contractReviewedPath,
    force,
  });
  if (emitJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(formatContractReviewReport(result));
  }
  if (!result.ok && !result.skipped) {
    process.exitCode = 1;
  }
}

function handleStatus(paths) {
  const meta = readBriefMeta(paths);
  const hasBrief = existsSync(paths.briefMdPath);
  const contractRead = readSafeContractText(paths.contractMdPath);
  const hasContract = contractRead.status === 'OK';
  const contractReviewed = hasContract ? isContractReviewedForCycle(paths.contractReviewedPath, paths.briefMetaPath) : false;
  const stampCheck = hasContract
    ? validateContractStamp({
      repositoryRoot: paths.root,
      contractPath: paths.contractMdPath,
      stampPath: paths.contractVerifiedPath,
    })
    : { ok: false };
  const contractVerified = stampCheck.ok;
  const freshness = inspectWorkspaceFreshness(paths.root, meta?.sourceSnapshotDigest ?? null);
  const diagnostics = inspectHarnessDiagnostics(paths.root);
  process.stdout.write(`${JSON.stringify({
    status: hasContract ? (contractVerified ? 'CONTRACT_VERIFIED' : 'CONTRACT_PRESENT') : (hasBrief ? 'BRIEF_READY' : 'IDLE'),
    briefPath: hasBrief ? '.harness/runtime/brief.md' : null,
    contractPath: hasContract ? '.harness/runtime/contract.md' : null,
    contractReviewed,
    contractVerified,
    workspaceFreshness: freshness.workspaceFreshness,
    observedTextFileCount: meta?.observedTextFileCount ?? null,
    diagnostics,
  }, null, 2)}\n`);
}

async function handleInit(paths, args) {
  let explicitProjectRoot = null;
  let dryRun = false;
  let yes = false;
  let force = false;
  let emitJson = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--yes' || arg === '-y') yes = true;
    else if (arg === '--force') force = true;
    else if (arg === '--json') emitJson = true;
    else if (arg === '--project-root' || arg === '--root') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
      explicitProjectRoot = next;
      i += 1;
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }

  const plan = analyzeProjectForInit(paths.root, { explicitProjectRoot });
  const renderPreview = () => [
    `[AEGIS][INIT] Raiz: ${plan.projectRoot ?? '.'} | sourceRoots: ${plan.sourceRoots.join(', ')}`,
    '--- .harness/config/project.json ---',
    JSON.stringify(plan.projectConfig, null, 2),
    '--- ARCHITECTURE.md (rascunho factual) ---',
    plan.architectureMarkdown.trimEnd(),
  ].join('\n');

  if (dryRun) {
    if (emitJson) process.stdout.write(`${JSON.stringify({ ok: true, dryRun: true, ...plan }, null, 2)}\n`);
    else process.stdout.write(`${renderPreview()}\n`);
    return;
  }

  if (!yes) {
    if (!process.stdin.isTTY) {
      if (emitJson) {
        process.stdout.write(`${JSON.stringify({ ok: false, reason: 'confirmation_required', ...plan }, null, 2)}\n`);
      } else {
        process.stderr.write(`${renderPreview()}\n[AEGIS][INIT] Confirmação humana necessária: revise acima e rode ./aegis init --yes (ou rode interativamente no terminal).\n`);
      }
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${renderPreview()}\n\n`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('Gravar arquivos acima (preservando existentes salvo --force)? [s/N] ')).trim().toLowerCase();
    rl.close();
    if (answer !== 's' && answer !== 'sim' && answer !== 'y' && answer !== 'yes') {
      process.stdout.write('[AEGIS][INIT] Cancelado pelo usuário.\n');
      return;
    }
  }

  const { created, skipped } = await writeInitArtifacts(paths.root, plan, { force });
  if (emitJson) {
    process.stdout.write(`${JSON.stringify({ ok: true, dryRun: false, created, skipped, projectConfig: plan.projectConfig }, null, 2)}\n`);
    return;
  }
  process.stdout.write([
    `[AEGIS][INIT] OK -> criados: ${created.length ? created.join(', ') : 'nenhum'} | preservados: ${skipped.length ? skipped.join(', ') : 'nenhum'}`,
    '- Revise ARCHITECTURE.md e rode ./aegis status para conferir cobertura das regras [hard].',
  ].join('\n') + '\n');
}

async function handleClean(paths) {
  if (existsSync(paths.runtimeDir) && lstatSync(paths.runtimeDir).isSymbolicLink()) {
    throw new Error('unsafe_runtime_symlink');
  }
  await rm(paths.runtimeDir, { recursive: true, force: true });
  process.stdout.write('[AEGIS] clean=PASS runtime_reset=1 product_preserved=1\n');
}

async function main() {
  const root = resolve(process.env['AEGIS_ROOT'] || process.cwd());
  const paths = resolveRuntimePaths(root);
  const [command, ...rest] = process.argv.slice(2);

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  switch (command) {
    case 'brief':
      await handleBrief(paths, rest);
      break;
    case '--issue':
      await handleBrief(paths, ['--issue', ...rest]);
      break;
    case 'verify-contract':
    case '--verify-contract':
    case '--verify':
      await handleVerifyContract(paths, rest);
      break;
    case 'review-contract':
    case '--review-contract':
      await handleReviewContract(paths, rest);
      break;
    case 'check':
    case '--check':
      await handleCheck(paths, rest);
      break;
    case 'guard-path':
    case '--guard-path':
      handleGuardPath(paths, rest);
      break;
    case 'status':
    case '--status':
      handleStatus(paths);
      break;
    case 'init':
    case '--init':
      await handleInit(paths, rest);
      break;
    case 'clean':
    case '--clean':
      await handleClean(paths);
      break;
    default:
      if (command.startsWith('--')) {
        throw new Error(`unknown_command:${command}`);
      }
      await handleBrief(paths, [command, ...rest]);
      break;
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[AEGIS][ERROR] ${message}\n`);
  process.exit(1);
});
