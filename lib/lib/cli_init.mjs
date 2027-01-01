import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { parseInitArgs } from './cli_args.mjs';
import { aegisCommand } from './command_name.mjs';
import { buildDetectorPreset, detectorApiKeySetupHint, detectorWarnings } from './detector_preset.mjs';
import { applyMcpPlan, MCP_IDES, planMcpInstall } from './mcp_installer.mjs';
import { formatProjectAuditSummary, runProjectAudit } from './product_checker.mjs';
import { analyzeProjectForInit, writeInitArtifacts } from './project_onboarding.mjs';
import { commitLayerAdvice, commitLayerLines, isAgentsBlueprintDraft, isArchitectureDraft, LOCAL_HOST_REL, parseHostSelection } from './commit_layers.mjs';
import { createInterface } from 'node:readline/promises';
import { readSafeJson, readSafeUtf8Text, writeFileAtomicSafe } from './safe_fs.mjs';
import { hostProfileLines } from './host_capabilities.mjs';

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

// Preset do Detector entra no projectConfig do preview: o humano vê modelo,
// base e NOME da env da chave antes de gravar. Sem --detector, nada muda.
function applyDetectorToPlan(plan, detector) {
  if (!detector?.model) return plan;
  const preset = buildDetectorPreset({
    model: detector.model,
    robotModel: detector.robotModel,
    ...(detector.baseUrl ? { baseUrl: detector.baseUrl } : {}),
    ...(detector.apiKeyEnv ? { apiKeyEnv: detector.apiKeyEnv } : {}),
    ...(detector.maxQuestions ? { maxQuestions: detector.maxQuestions } : {}),
    trainsOnRequests: detector.trainsOnRequests,
  });
  plan.projectConfig = { ...plan.projectConfig, ambiguityHunter: preset };
  return plan;
}

function readDiskConfig(root) {
  const read = readSafeJson(resolve(root, '.harness/config/project.json'), { repositoryRoot: root });
  return read.status === 'OK' && read.value && typeof read.value === 'object' ? read.value : null;
}

export function detectorSummaryLines(hunter, env = process.env) {
  if (!hunter?.enabled) {
    return [`[AEGIS][INIT] Detector: desligado (ligue com ${aegisCommand} init --detector <modelo> --robot <modelo>).`];
  }
  const keyLines = hunter.preset && hunter.apiKeyEnv
    ? [env?.[hunter.apiKeyEnv]
      ? `[AEGIS][INIT] Chave do Detector: env ${hunter.apiKeyEnv} definida neste ambiente (valor não gravado).`
      : `[AEGIS][INIT] Ação necessária: env ${hunter.apiKeyEnv} não definida neste ambiente. ${detectorApiKeySetupHint(hunter.apiKeyEnv, aegisCommand)}`]
    : [];
  return [
    `[AEGIS][INIT] Detector: ${hunter.model} via ${hunter.baseUrl ?? 'comando do host'}; chave lida da env ${hunter.apiKeyEnv ?? '(allowlist)'} (valor nunca gravado).`,
    ...keyLines,
    ...detectorWarnings(hunter).map((w) => `[AEGIS][INIT] Aviso: ${w}`),
  ];
}

function blueprintDraftFilesOnDisk(root) {
  const arch = readSafeUtf8Text(resolve(root, 'ARCHITECTURE.md'), { repositoryRoot: root });
  const agents = readSafeUtf8Text(resolve(root, 'AGENTS.md'), { repositoryRoot: root });
  // Ausente = o init vai gerar em rascunho; presente só é rascunho com marcador.
  const draftFiles = [];
  if (arch.status === 'MISSING' || isArchitectureDraft(arch.text)) draftFiles.push('ARCHITECTURE.md');
  if (agents.status === 'MISSING' || isAgentsBlueprintDraft(agents.text)
    || (agents.status === 'OK' && !agents.text?.includes('<!-- aegis:begin -->'))) draftFiles.push('AGENTS.md');
  return draftFiles;
}

function renderInitPreview(plan, mcp, existingHunter = undefined) {
  const previewAdvice = commitLayerAdvice({
    created: ['.harness/config/project.json', 'ARCHITECTURE.md', 'AGENTS.md', '.gitignore', ...(plan.ide.files ?? [])],
    draftFiles: plan.blueprintDraftFiles ?? ['ARCHITECTURE.md', 'AGENTS.md'],
  });
  const preservedNote = existingHunter !== undefined
    ? ['[AEGIS][INIT] project.json existente será preservado; pedido de Detector entra por merge só do bloco ambiguityHunter.']
    : [];
  return [
    `[AEGIS][INIT] Raiz: ${plan.projectRoot ?? '.'} | sourceRoots: ${plan.sourceRoots.join(', ')} | AST: ${(plan.astLanguages ?? []).join(', ') || 'nenhuma'} (só essas linguagens carregam parser)`,
    `[AEGIS][INIT] IDE: ${plan.ide.name ?? 'não detectada'} (evidência: ${plan.ide.evidence.join('; ') || 'nenhuma'}) | adaptador: ${plan.ide.adapter ?? 'nenhum'}${plan.ide.warning ? ` | aviso: ${plan.ide.warning}` : ''}`,
    ...(plan.packageManager ? [`[AEGIS][INIT] Gerenciador de pacotes: ${plan.packageManager.name} (${plan.packageManager.source}${plan.packageManager.lockfile ? `, ${plan.packageManager.lockfile}` : ''})`] : []),
    ...(plan.warnings ?? []).map((warning) => `[AEGIS][INIT] Aviso: ${warning}`),
    ...(plan.updateRecommendations ?? []).map((rec) => `[AEGIS][INIT] Atualização recomendada: ${rec}`),
    ...preservedNote,
    ...detectorSummaryLines(existingHunter !== undefined && !plan.projectConfig?.ambiguityHunter ? existingHunter : plan.projectConfig?.ambiguityHunter),
    ...formatInitMcpLines(mcp),
    ...commitLayerLines(previewAdvice).map((line) => `[AEGIS][INIT] ${line}`),
    `[AEGIS][INIT] Host desta máquina fica só em ${LOCAL_HOST_REL} (ignorado, nunca commitado); ao clonar em outra casa, o init redetecta e reconfigura aquela casa.`,
    ...hostProfileLines(plan.hostProfile).map((line) => `[AEGIS][INIT] ${line}`),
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

function planInitMcp(paths, { noMcp, explicitIde, detectedIde = null, ideAmbiguous = false }) {
  if (noMcp) return { skipped: true, skipReason: 'no_mcp', plan: [] };
  // MCP global só com IDE declarada (--ide) ou detectada NESTE projeto
  // (marcador/ambiente). Config existente no home NÃO é detecção: init num
  // repo sem IDE não escreve em ~/.config/opencode nem ~/.codex (caso
  // Askesis). Quem quer global sem IDE usa `install-mcp --ide <nome|all>`.
  const declared = explicitIde ? String(explicitIde).split(',').map((x) => x.trim()) : (detectedIde ? [detectedIde] : []);
  if (!declared.length) return { skipped: true, skipReason: ideAmbiguous ? 'ambiguous_ide' : 'no_ide_detected', plan: [] };
  const ides = declared.filter((ide) => MCP_IDES.includes(ide));
  if (!ides.length) {
    return { skipped: true, skipReason: `ide_${declared.join(',')}`, explicit: explicitIde !== null && explicitIde !== undefined, plan: [] };
  }
  try {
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
    if (mcp.skipReason === 'no_mcp') return ['[AEGIS][INIT] MCP: pulado (--no-mcp).'];
    if (mcp.skipReason === 'no_ide_detected' || mcp.skipReason === 'ambiguous_ide') {
      const why = mcp.skipReason === 'ambiguous_ide' ? 'IDE ambígua neste projeto' : 'nenhuma IDE detectada neste projeto';
      return [`[AEGIS][INIT] MCP: pulado — ${why}; nada escrito nas configs globais. Para configurar mesmo assim: ${aegisCommand} install-mcp --ide <opencode|codex|antigravity|all> --yes ou init --ide <muse|opencode|antigravity|codex|claude|cursor|other:nome|none> --yes.`];
    }
    const ideName = String(mcp.skipReason ?? '').replace(/^ide_/u, '');
    return [`[AEGIS][INIT] MCP: pulado (IDE ${ideName}${mcp.explicit ? ' declarada em --ide' : ' detectada'} sem MCP).`];
  }
  if (mcp.error) return [`[AEGIS][INIT] MCP: aviso — ${mcp.error} (init continua; corrija e rode install-mcp).`];
  if (mcp.plan.length === 0) return ['[AEGIS][INIT] MCP: nenhuma IDE detectada (OpenCode/Codex/Antigravity); nada a configurar.'];
  return mcp.plan.map((step) => `[AEGIS][INIT] MCP ${step.target.ide}: ${step.action} ${step.target.path}`);
}

function initNextSteps({ hasGit = true, plan = null, advice }) {
  const steps = [];
  if (advice.waitApproval.length > 0) {
    steps.push(`Revise a planta em rascunho (${advice.waitApproval.join(', ')}): confirme/edite as regras e aprove trocando os marcadores draft por approved (ARCHITECTURE.md: architecture-status; AGENTS.md: blueprint-status). Até aprovar, rascunho não vira lei — nenhuma regra dele é cobrada — e o commit da planta NÃO é sugerido.`);
  } else {
    steps.push('Planta aprovada pelo dono: ARCHITECTURE.md/AGENTS.md podem ir ao repositório e as regras passam a ser cobradas.');
  }
  steps.push(...commitLayerLines(advice));
  if (hasGit && advice.commitNow.length > 0) {
    steps.push(`Commite agora só a config do projeto (${advice.commitNow.join(', ')}${advice.waitApproval.length ? '; deixe a planta em rascunho fora até aprovar' : ''}) antes da primeira demanda/selo: sem commit, o check acusa a própria instalação como mudança fora de escopo.`);
  }
  if (plan?.ide?.ambiguous && plan.ide.question) {
    steps.push(`Pergunta (host ambíguo, nada escrito nas configs globais): ${plan.ide.question.question} Opções: ${plan.ide.question.options.map((o) => o.command).join(' | ')}.`);
  }
  steps.push(`Rode ${aegisCommand} doctor e ${aegisCommand} status --audit para conferir cobertura e reexecutar a auditoria.`);
  return steps;
}

function adviceForResult({ created, skipped, plan }) {
  const clean = (list) => list.map((rel) => rel.replace(/ \(merge [^)]*\)$/u, ''));
  return commitLayerAdvice({
    created: clean(created), skipped: clean(skipped),
    draftFiles: plan.blueprintDraftFiles ?? ['ARCHITECTURE.md', 'AGENTS.md'],
  });
}

function emitInitSuccess({ emitJson, created, skipped, backups, localOnly = [LOCAL_HOST_REL], plan, audit, mcp, mcpResults, detectorNotApplied, diskConfig, auditBaseline = true }) {
  if (detectorNotApplied) process.exitCode = 1;
  const advice = adviceForResult({ created, skipped, plan });
  const nextSteps = initNextSteps({ hasGit: plan.hasGit !== false, plan, advice });
  if (emitJson) {
    printJson({
      ok: !detectorNotApplied, dryRun: false, created, skipped, backups, localOnly, commitLayers: advice,
      ideQuestion: plan.ide?.question ?? null,
      hostProfile: plan.hostProfile ?? null,
      projectConfig: diskConfig ?? plan.projectConfig, audit,
      ...(detectorNotApplied ? { detectorNotApplied: true } : {}),
      mcp: { ...summarizeMcpPlan(mcp), results: mcpResults },
      warnings: plan.warnings ?? [],
      ideWarning: plan.ide?.warning ?? null,
      detector: detectorSummaryLines(diskConfig?.ambiguityHunter ?? plan.projectConfig?.ambiguityHunter),
      nextSteps,
    });
    return;
  }
  process.stdout.write([
    `[AEGIS][INIT] OK -> criados: ${created.length ? created.join(', ') : 'nenhum'} | preservados: ${skipped.length ? skipped.join(', ') : 'nenhum'}${backups.length ? ` | backups: ${backups.join(', ')}` : ''}`,
    `[AEGIS][INIT] Só nesta máquina (ignorado, nunca commitar): ${localOnly.join(', ')}`,
    ...(plan.warnings ?? []).map((warning) => `[AEGIS][INIT] Aviso: ${warning}`),
    ...formatProjectAuditSummary(audit, { baseline: auditBaseline }),
    ...(mcpResults ? mcpResults.map((r) => `[AEGIS][INIT] MCP ${r.ide}: ${r.action} ${r.path}${r.backup ? ` (backup: ${r.backup})` : ''} — reinicie a IDE.`) : formatInitMcpLines(mcp)),
    ...detectorSummaryLines(diskConfig?.ambiguityHunter ?? plan.projectConfig?.ambiguityHunter),
    ...hostProfileLines(plan.hostProfile).map((line) => `[AEGIS][INIT] ${line}`),
    ...(detectorNotApplied
      ? ['[AEGIS][INIT] ERRO: o Detector pedido NÃO foi aplicado (config existente ilegível/inválida); corrija .harness/config/project.json e repita.']
      : []),
    `- Próximos comandos: ${aegisCommand} doctor | ${aegisCommand} brief "<demanda>" | ${aegisCommand} verify-contract (selo humano no terminal).`,
    ...nextSteps.map((step) => `- ${step}`),
    ...(plan.ide.warning ? [`- Aviso: ${plan.ide.warning}`] : []),
  ].join('\n') + '\n');
}

async function promptHostSelection(plan) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !plan.ide?.question) return null;
  const options = plan.ide.question.options;
  process.stdout.write(`\n[AEGIS][INIT] ${plan.ide.question.question}\n`);
  options.forEach((option, index) => process.stdout.write(`  ${index + 1}) ${option.ide}\n`));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('Escolha número/nome, outro:<nome>, none ou várias casas por vírgula (Enter = caminho seguro): ');
    const selected = parseHostSelection(answer, options.map((o) => o.ide).filter((x) => x !== 'other' && x !== 'none'));
    if (selected === 'other') {
      const manual = await rl.question('Nome do ambiente: ');
      return manual.trim() ? `other:${manual.trim().toLowerCase()}` : null;
    }
    return selected;
  } finally { rl.close(); }
}

export async function handleInit(paths, args) {
  const { explicitProjectRoot, dryRun, yes, force, emitJson, gitHook, noAudit, noMcp, answersPath, explicitIde, detector } = parseInitArgs(args);
  let answers = null;
  if (answersPath) {
    const readRes = readSafeJson(resolve(paths.root, answersPath), { repositoryRoot: paths.root });
    if (readRes.status !== 'OK') throw new Error(`invalid_init_answers:${readRes.status.toLowerCase()}`);
    answers = readRes.value;
  }
  let plan = applyDetectorToPlan(
    analyzeProjectForInit(paths.root, { explicitProjectRoot, answers, force, explicitIde }),
    detector,
  );
  let mcp = planInitMcp(paths, { noMcp, explicitIde, detectedIde: plan.ide?.name ?? null, ideAmbiguous: plan.ide?.ambiguous === true });
  plan.hasGit = existsSync(resolve(paths.root, '.git'));
  plan.blueprintDraftFiles = blueprintDraftFilesOnDisk(paths.root);
  const existingConfig = force ? null : readDiskConfig(paths.root);
  let preview = renderInitPreview(plan, mcp, existingConfig ? existingConfig.ambiguityHunter ?? null : undefined);

  if (!dryRun && !yes && !emitJson && explicitIde === null && plan.ide?.question) {
    const selected = await promptHostSelection(plan);
    if (selected) {
      plan = applyDetectorToPlan(analyzeProjectForInit(paths.root, { explicitProjectRoot, answers, force, explicitIde: selected }), detector);
      mcp = planInitMcp(paths, { noMcp, explicitIde: selected, detectedIde: plan.ide?.name ?? null, ideAmbiguous: plan.ide?.ambiguous === true });
      plan.hasGit = existsSync(resolve(paths.root, '.git'));
      plan.blueprintDraftFiles = blueprintDraftFilesOnDisk(paths.root);
      preview = renderInitPreview(plan, mcp, existingConfig ? existingConfig.ambiguityHunter ?? null : undefined);
    }
  }
  if (dryRun) {
    if (emitJson) printJson({ ok: true, dryRun: true, ...plan, commitLayers: commitLayerAdvice({ created: ['.harness/config/project.json', 'ARCHITECTURE.md', 'AGENTS.md', '.gitignore'], draftFiles: plan.blueprintDraftFiles }), localOnly: [LOCAL_HOST_REL], mcp: summarizeMcpPlan(mcp) });
    else process.stdout.write(`${preview}\n`);
    return;
  }
  if (!confirmInitProceed({ yes, emitJson, plan, preview, mcp })) return;

  const { created, skipped, backups, localOnly } = await writeInitArtifacts(paths.root, plan, { force, gitHook });
  // Config preservada + pedido de Detector: merge só do bloco, resto intacto.
  let detectorNotApplied = false;
  const detectorChangeRequested = Boolean(detector?.model || detector?.noDetector);
  if (skipped.includes('.harness/config/project.json')) {
    const disk = readDiskConfig(paths.root);
    if (!disk) { if (detectorChangeRequested) detectorNotApplied = true; }
    else {
      const merged = { ...disk, astLanguages: plan.astLanguages };
      // Migração: config antiga pode ter lintCommand auto-gerado apontando
      // p/ config órfã; o plano novo já decidiu — disco segue o plano.
      if ((plan.warnings ?? []).some((w) => /órfã/u.test(w))
        && JSON.stringify(disk.lintCommand ?? null) !== JSON.stringify(plan.projectConfig.lintCommand ?? null)) {
        if (plan.projectConfig.lintCommand) merged.lintCommand = plan.projectConfig.lintCommand;
        else merged.lintCommand = undefined;
        created.push('.harness/config/project.json (merge lint órfão)');
      }
      if (detectorChangeRequested) {
        merged.ambiguityHunter = detector.model
          ? plan.projectConfig.ambiguityHunter
          : { ...(disk.ambiguityHunter ?? {}), enabled: false };
      }
      await writeFileAtomicSafe(
        resolve(paths.root, '.harness/config/project.json'),
        `${JSON.stringify(merged, null, 2)}\n`,
        { repositoryRoot: paths.root },
      );
      created.push('.harness/config/project.json (merge astLanguages)');
    }
  }
  /** @type {any[] | null} */
  let mcpResults = null;
  if (!mcp.skipped && !mcp.error && mcp.plan.length > 0) {
    try {
      mcpResults = applyMcpPlan(mcp.plan);
    } catch (error) {
      mcp.error = error instanceof Error ? error.message : String(error);
    }
  }
  const auditRun = noAudit ? null : runProjectAudit({ repositoryRoot: paths.root });
  // Baseline só na primeira instalação: re-init/--force em repo já instalado
  // não pode rotular apontamento recente como pré-instalação.
  const auditBaseline = !force && !skipped.includes('.harness/config/project.json');
  const audit = auditRun ? {
    ...auditRun,
    baseline: auditBaseline,
    baselineNote: auditBaseline
      ? 'foto inicial pré-instalação: apontamentos já existiam antes do Aegis; não são erro novo nem bloqueiam'
      : 'foto atual do repo (re-init): não distingue novo de antigo; compare com a baseline da primeira instalação',
  } : null;
  plan.blueprintDraftFiles = blueprintDraftFilesOnDisk(paths.root);
  emitInitSuccess({ emitJson, created, skipped, backups, localOnly, plan, audit, mcp, mcpResults, detectorNotApplied, diskConfig: readDiskConfig(paths.root), auditBaseline });
}
