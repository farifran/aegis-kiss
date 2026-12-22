import { resolve } from 'node:path';
import process from 'node:process';
import { parseInitArgs } from './cli_args.mjs';
import { aegisCommand } from './command_name.mjs';
import { applyMcpPlan, MCP_IDES, planMcpInstall } from './mcp_installer.mjs';
import { formatProjectAuditSummary, runProjectAudit } from './product_checker.mjs';
import { analyzeProjectForInit, writeInitArtifacts } from './project_onboarding.mjs';
import { readSafeJson } from './safe_fs.mjs';

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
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

function emitInitSuccess({ emitJson, created, skipped, backups, plan, audit, mcp, mcpResults }) {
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

export async function handleInit(paths, args) {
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
  emitInitSuccess({ emitJson, created, skipped, backups, plan, audit, mcp, mcpResults });
}
