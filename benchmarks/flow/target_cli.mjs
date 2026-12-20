import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { buildDemandBrief } from '../../lib/lib/brief_renderer.mjs';
import { parseContractJson, renderContractMarkdown } from '../../lib/lib/contract_json.mjs';
import { verifyContractMarkdown } from '../../lib/lib/contract_verifier.mjs';
import { emitGateFailure } from '../../lib/lib/gate_event.mjs';
import { executeVerifyContract } from '../../lib/lib/human_seal.mjs';
import { clearCheckPassStamp, runProductCheck, verifyStagedCheckPass, writeCheckPassStamp } from '../../lib/lib/product_checker.mjs';
import { CONTRACT_SEMANTICS_SCHEMA } from '../../lib/lib/protocol_manifest.mjs';
import { codingAgentEnvVars } from '../../lib/lib/subprocess_env.mjs';
import { observeWorkspace, resolveRuntimePaths, writeFileAtomic } from '../../lib/lib/workspace_observer.mjs';

export const TARGET_CONTEXT_SCHEMA = 'aegis.target_context.v1';
export const TARGET_HANDOFF_SCHEMA = 'aegis.target_handoff.v1';
export const TARGET_EVIDENCE_SCHEMA = 'aegis.target_evidence.v1';
const CONTEXT_BYTE_LIMIT = 8_192;

function selfCommand(cliScriptPath) {
  return `node "${cliScriptPath}"`;
}

function targetDecisionSchema() {
  return {
    template: {
      schema: CONTRACT_SEMANTICS_SCHEMA,
      scope: ['<objetivo conciso>'],
      authorizedFiles: [{ path: 'src/<arquivo>', isNew: false }],
      outOfScope: ['<fora do escopo>'],
      decisions: ['<decisão técnica ou resposta às perguntas>'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: '<título exato usado no teste>', given: '<dado>', when: '<quando>', then: '<então>' },
        { id: 'AC-2', title: '<título exato usado no teste>', given: '<dado>', when: '<quando>', then: '<então>' },
      ],
    },
    rules: [
      'Use exatamente as chaves do template; campos extras ou derivados são rejeitados.',
      'authorizedFiles aceita apenas { path, isNew } dentro de src/.',
      'scenarios exige ao menos 2 itens com id único AC-N e título curto (use o mesmo título nos testes).',
      'risk é "normal" ou "high"; nunca coloque linha "Risco:" dentro de decisions.',
      'Responda qualquer item de questions[] em decisions[] antes de rodar apply.',
    ],
  };
}

function buildDirectedQuestions(brief) {
  const questions = [];
  if (brief.discoveryStatus === 'UNKNOWN' || brief.discoveryStatus === 'INCOMPLETE') {
    questions.push({
      id: 'Q-DISCOVERY',
      topic: 'target_files',
      question: 'Discovery incompleto: quais arquivos exatos devem entrar em authorizedFiles?',
      evidence: brief.coverage?.candidatePaths?.slice(0, 6) ?? [],
      answerIn: 'authorizedFiles',
    });
  }
  const policyFile = brief.sourceEvidence.find((entry) => /policy|constants|rules/iu.test(entry.path))
    ?? brief.directImports.find((entry) => /policy|constants|rules/iu.test(entry.path));
  if (policyFile) {
    questions.push({
      id: 'Q-POLICY',
      topic: 'domain_boundaries',
      question: `Confirme em decisions[] os limites/regras de domínio definidos em ${policyFile.path} (ex.: fronteiras inválidas e precedência de cálculos).`,
      evidence: [policyFile.path],
      answerIn: 'decisions',
    });
  }
  return questions;
}

function packContextToBudget(payload) {
  let serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') <= CONTEXT_BYTE_LIMIT) return { payload, serialized, truncated: false };
  const suffix = '\n// [truncado pelo teto de 8 KiB]';
  const trimmed = { ...payload, truncated: true, evidence: payload.evidence.map((item) => ({ ...item })) };
  for (let guard = 0; guard < 64 && Buffer.byteLength(`${JSON.stringify(trimmed, null, 2)}\n`, 'utf8') > CONTEXT_BYTE_LIMIT; guard += 1) {
    const longest = trimmed.evidence.reduce((best, item) => (item.content.length > (best?.content.length ?? 0) ? item : best), null);
    if (!longest || longest.content.length <= 240) {
      if (trimmed.evidence.length > 1) {
        trimmed.evidence.pop();
      } else {
        break;
      }
    } else {
      const clean = longest.content.endsWith(suffix) ? longest.content.slice(0, -suffix.length) : longest.content;
      const nextLen = Math.max(120, Math.floor(clean.length * 0.6));
      longest.content = `${clean.slice(0, nextLen)}${suffix}`;
      longest.truncated = true;
    }
  }
  serialized = `${JSON.stringify(trimmed, null, 2)}\n`;
  return { payload: trimmed, serialized, truncated: true };
}

async function handleStart(repo, cliScriptPath, demandParts) {
  const demand = demandParts.join(' ').trim();
  if (!demand) throw new Error('missing_demand');
  const paths = resolveRuntimePaths(repo);
  mkdirSync(paths.runtimeDir, { recursive: true });
  const workspaceObservation = observeWorkspace(repo);
  const brief = buildDemandBrief({ repositoryRoot: repo, intent: demand, workspaceObservation });

  const relatedPaths = [...new Set([
    ...(brief.coverage?.candidatePaths ?? []),
    ...(brief.directImports ?? []).map((item) => item.path),
  ])].filter((rel) => !brief.sourceEvidence.some((e) => e.path === rel)).slice(0, 8);

  const basePayload = {
    schema: TARGET_CONTEXT_SCHEMA,
    demand,
    baseCommitSha: brief.baseCommitSha ?? null,
    snapshotDigest: brief.sourceSnapshotDigest ?? null,
    discoveryStatus: brief.discoveryStatus,
    truncated: false,
    evidence: brief.sourceEvidence.map((entry) => ({
      path: entry.path,
      selection: entry.selection,
      startLine: entry.startLine,
      endLine: entry.endLine,
      truncated: Boolean(entry.truncated),
      content: entry.content,
    })),
    relatedPaths,
    questions: buildDirectedQuestions(brief),
    decisionSchema: targetDecisionSchema(),
  };

  const { payload, serialized } = packContextToBudget(basePayload);
  const contextPath = resolve(paths.runtimeDir, 'context.json');
  await writeFileAtomic(contextPath, serialized, { repositoryRoot: repo });
  await writeFileAtomic(resolve(paths.runtimeDir, 'brief-meta.json'), `${JSON.stringify({
    schema: 'aegis.brief_meta.v1',
    intent: demand,
    baseCommitSha: brief.baseCommitSha ?? null,
    sourceSnapshotDigest: brief.sourceSnapshotDigest ?? null,
    discoveryStatus: brief.discoveryStatus,
    briefBytes: Buffer.byteLength(serialized, 'utf8'),
  }, null, 2)}\n`, { repositoryRoot: repo });

  process.stdout.write(`${JSON.stringify({
    ok: true,
    state: 'DECISION_REQUIRED',
    actor: 'model_input',
    contextPath: '.harness/runtime/context.json',
    contextBytes: Buffer.byteLength(serialized, 'utf8'),
    evidenceFiles: payload.evidence.map((item) => item.path),
    questionsCount: payload.questions.length,
    next: `Leia .harness/runtime/context.json, grave .harness/runtime/decision.json e rode \`${selfCommand(cliScriptPath)} apply\`.`,
  })}\n`);
  return 0;
}

function rewriteTargetFixHint(rawHint, cliScriptPath) {
  const hint = typeof rawHint === 'string' && rawHint.length > 0 ? rawHint : `Corrija e rode ${selfCommand(cliScriptPath)} apply ou check.`;
  return hint
    .replaceAll('./aegis verify-contract --dry-run', `${selfCommand(cliScriptPath)} apply`)
    .replaceAll('aegis verify-contract --dry-run', `${selfCommand(cliScriptPath)} apply`)
    .replaceAll('./aegis check', `${selfCommand(cliScriptPath)} check`)
    .replaceAll('aegis check', `${selfCommand(cliScriptPath)} check`)
    .replaceAll('.harness/runtime/contract.md', '.harness/runtime/decision.json')
    .replaceAll('.harness/runtime/contract.json', '.harness/runtime/decision.json');
}

async function handleApply(repo, cliScriptPath, rawDecisionPath) {
  const paths = resolveRuntimePaths(repo);
  const decisionPath = rawDecisionPath ? resolve(repo, rawDecisionPath) : resolve(paths.runtimeDir, 'decision.json');
  const emitErr = (payload) => emitGateFailure((chunk) => process.stderr.write(chunk), payload);
  if (!existsSync(decisionPath)) {
    const fixHint = `Crie .harness/runtime/decision.json seguindo decisionSchema de .harness/runtime/context.json e rode ${selfCommand(cliScriptPath)} apply.`;
    emitErr({ command: 'apply', gate: 'contract', code: 'DECISION_MISSING', fixHint });
    process.stdout.write(`${JSON.stringify({ ok: false, state: 'DECISION_INVALID', errors: [{ code: 'DECISION_MISSING', field: '/', message: 'decision.json ausente', fixHint }] })}\n`);
    return 1;
  }
  const raw = readFileSync(decisionPath, 'utf8');
  const parsed = parseContractJson(raw);
  const verification = verifyContractMarkdown({
    repositoryRoot: repo,
    contractPath: decisionPath,
  });

  if (!parsed.ok || !verification.ok) {
    const rawDiags = !parsed.ok ? parsed.diagnostics : (verification.diagnostics ?? []);
    const errors = rawDiags.map((diag) => ({
      code: diag.code ?? verification.code ?? 'CONTRACT_INVALID',
      field: diag.evidence?.field ?? null,
      message: diag.message ?? 'Contrato inválido.',
      fixHint: rewriteTargetFixHint(diag.action ?? verification.fixHint, cliScriptPath),
    }));
    if (errors.length === 0) {
      errors.push({
        code: verification.code ?? 'CONTRACT_INVALID',
        field: null,
        message: (verification.errors ?? []).join('; ') || 'Contrato inválido.',
        fixHint: rewriteTargetFixHint(verification.fixHint, cliScriptPath),
      });
    }
    const primary = errors[0];
    emitErr({ command: 'apply', gate: 'contract', code: primary.code, fixHint: primary.fixHint });
    process.stdout.write(`${JSON.stringify({ ok: false, state: 'DECISION_INVALID', errors })}\n`);
    return 1;
  }

  const canonicalJson = `${JSON.stringify(parsed.data, null, 2)}\n`;
  const renderedMd = renderContractMarkdown(parsed.data).markdown;
  mkdirSync(paths.runtimeDir, { recursive: true });
  await writeFileAtomic(paths.contractJsonPath, canonicalJson, { repositoryRoot: repo });
  await writeFileAtomic(paths.contractMdPath, renderedMd, { repositoryRoot: repo });

  process.stdout.write(`${JSON.stringify({
    ok: true,
    state: 'SEAL_REQUIRED',
    actor: 'human_seal',
    contractPath: '.harness/runtime/contract.json',
    digest: verification.contractSemanticDigest,
    risk: verification.risk,
    authorizedFiles: verification.authorizedPaths,
    scenarioIds: verification.scenarioIds,
    next: 'Pare e aguarde o selo humano.',
  })}\n`);
  return 0;
}

function sanitizedSealEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !codingAgentEnvVars.includes(key)));
}

async function writeCleanHandoff(repo) {
  const paths = resolveRuntimePaths(repo);
  const context = JSON.parse(readFileSync(resolve(paths.runtimeDir, 'context.json'), 'utf8'));
  const contract = JSON.parse(readFileSync(paths.contractJsonPath, 'utf8'));
  const handoff = {
    schema: TARGET_HANDOFF_SCHEMA,
    demand: context.demand,
    contract,
    evidence: context.evidence,
    relatedPaths: context.relatedPaths,
  };
  const serialized = `${JSON.stringify(handoff, null, 2)}\n`;
  await writeFileAtomic(resolve(paths.runtimeDir, 'handoff.json'), serialized, { repositoryRoot: repo });
  return Buffer.byteLength(serialized, 'utf8');
}

async function handleSeal(repo, flags) {
  const paths = resolveRuntimePaths(repo);
  const simulate = flags.includes('--benchmark-seal');
  const emitHandoff = flags.includes('--handoff');
  if (!simulate) {
    const status = await executeVerifyContract({ paths, args: [], env: process.env });
    return status;
  }
  const stdout = [];
  const stderr = [];
  const status = await executeVerifyContract({
    paths,
    args: [],
    env: sanitizedSealEnv(),
    stdinIsTTY: true,
    stdoutIsTTY: true,
    stderrIsTTY: true,
    readConfirmation: async () => 's',
    writeStdout: (chunk) => { stdout.push(String(chunk)); },
    writeStderr: (chunk) => { stderr.push(String(chunk)); },
  });
  if (status !== 0) {
    process.stderr.write(stderr.join(''));
    return status;
  }
  const handoffBytes = emitHandoff ? await writeCleanHandoff(repo) : null;
  process.stdout.write(`${JSON.stringify({
    ok: true,
    state: 'IMPLEMENTING',
    actor: 'model_input',
    sealed: true,
    handoffPath: emitHandoff ? '.harness/runtime/handoff.json' : null,
    handoffBytes,
  })}\n`);
  return 0;
}

function readAuthorizedPathsFromContract(paths) {
  const raw = JSON.parse(readFileSync(paths.contractJsonPath, 'utf8'));
  return Array.isArray(raw.authorizedFiles)
    ? raw.authorizedFiles.map((entry) => entry?.path).filter((value) => typeof value === 'string' && value.length > 0)
    : [];
}

function stageAuthorizedFiles(repo, authorizedFiles) {
  if (authorizedFiles.length === 0) return { ok: false, error: 'Nenhum arquivo autorizado em contract.json.' };
  const res = spawnSync('git', ['add', '--', ...authorizedFiles], { cwd: repo, encoding: 'utf8' });
  if (res.status !== 0) return { ok: false, error: (res.stderr || res.stdout || 'git add falhou').trim() };
  return { ok: true, error: null };
}

function compactCheckFailures(checkResult, cliScriptPath) {
  const failures = [];
  for (const stage of checkResult.results ?? []) {
    if (stage.ok) continue;
    failures.push({
      stage: stage.name,
      code: stage.code ?? 'STAGE_FAILED',
      summary: stage.summary ?? stage.name,
      details: Array.isArray(stage.details) ? stage.details.slice(0, 6) : [],
      fixHint: rewriteTargetFixHint(stage.fixHint, cliScriptPath),
    });
  }
  return failures;
}

async function handleCheck(repo, cliScriptPath) {
  const paths = resolveRuntimePaths(repo);
  const checkResult = runProductCheck({
    repositoryRoot: repo,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    recordCheckPass: true,
  });

  const failures = compactCheckFailures(checkResult, cliScriptPath);
  let stagedVerified = false;
  let treeSha = checkResult.treeSha ?? null;

  if (checkResult.ok) {
    const wrote = await writeCheckPassStamp({
      repositoryRoot: repo,
      contractPath: paths.contractMdPath,
      contractVerifiedPath: paths.contractVerifiedPath,
      stampPath: paths.lastCheckPath,
      scenarioTrace: checkResult.scenarioTrace,
      expectedTreeSha: checkResult.treeSha ?? null,
    });
    if (!wrote) clearCheckPassStamp(paths.lastCheckPath, { repositoryRoot: repo });
    treeSha = wrote?.treeSha ?? treeSha;
    const authorized = readAuthorizedPathsFromContract(paths);
    const staged = stageAuthorizedFiles(repo, authorized);
    if (!staged.ok) {
      failures.push({
        stage: 'stage',
        code: 'GIT_STAGE_FAILED',
        summary: 'Falha ao fazer stage dos arquivos autorizados',
        details: [staged.error],
        fixHint: `Verifique os arquivos autorizados e rode \`${selfCommand(cliScriptPath)} check\`.`,
      });
    } else {
      const stagedCheck = verifyStagedCheckPass({
        repositoryRoot: repo,
        contractPath: paths.contractMdPath,
        contractVerifiedPath: paths.contractVerifiedPath,
        stampPath: paths.lastCheckPath,
      });
      stagedVerified = Boolean(stagedCheck.ok);
      treeSha = stagedCheck.stagedTreeSha ?? treeSha;
      if (!stagedCheck.ok) {
        failures.push({
          stage: 'staged',
          code: stagedCheck.code ?? 'STAGED_CHECK_FAILED',
          summary: stagedCheck.reason ?? 'Index staged diverge do check.',
          details: [],
          fixHint: `Rode \`${selfCommand(cliScriptPath)} check\` novamente sem editar arquivos após o check.`,
        });
      }
    }
  } else {
    clearCheckPassStamp(paths.lastCheckPath, { repositoryRoot: repo });
  }

  const ok = checkResult.ok && stagedVerified && failures.length === 0;
  const evidence = {
    schema: TARGET_EVIDENCE_SCHEMA,
    ok,
    state: ok ? 'DONE' : 'FIX_REQUIRED',
    treeSha,
    stagedVerified,
    checks: Object.fromEntries((checkResult.results ?? []).map((stage) => [stage.name, stage.ok ? 'PASS' : 'FAIL'])),
    failures,
  };
  await writeFileAtomic(resolve(paths.runtimeDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, { repositoryRoot: repo });

  if (!ok) {
    const primary = failures[0] ?? { code: 'CHECK_FAILED', fixHint: `Corrija as falhas e rode ${selfCommand(cliScriptPath)} check.` };
    emitGateFailure((chunk) => process.stderr.write(chunk), { command: 'check', gate: 'check', code: primary.code, fixHint: primary.fixHint });
    process.stdout.write(`${JSON.stringify(evidence)}\n`);
    return 1;
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    state: 'DONE',
    treeSha,
    stagedVerified: true,
    evidencePath: '.harness/runtime/evidence.json',
  })}\n`);
  return 0;
}

async function main() {
  const cliScriptPath = resolve(import.meta.filename);
  const rawRepo = process.env['AEGIS_ROOT'] ? resolve(process.env['AEGIS_ROOT']) : process.cwd();
  const repo = existsSync(rawRepo) ? realpathSync(rawRepo) : rawRepo;
  const [subcommand, ...rest] = process.argv.slice(2);
  if (subcommand === 'start') return handleStart(repo, cliScriptPath, rest);
  if (subcommand === 'apply') return handleApply(repo, cliScriptPath, rest[0] ?? null);
  if (subcommand === 'seal') return handleSeal(repo, rest);
  if (subcommand === 'check') return handleCheck(repo, cliScriptPath);
  process.stderr.write('[AEGIS][TARGET] uso: target_cli.mjs <start|apply|seal|check>\n');
  return 2;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`[AEGIS][TARGET] ERROR ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
