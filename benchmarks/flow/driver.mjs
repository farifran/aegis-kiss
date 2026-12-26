// Driver de diagnóstico pareado (Atual × Sem Aegis) com workspaces isolados,
// selo humano automatizado no braço Aegis, holdout comportamental cego,
// ledger JSONL completo e hard-stops de tempo de parede (20 min) e USD.
//
// Uso:
//   node benchmarks/flow/driver.mjs --manifest <tasks.json> [--dry-run]
//   node benchmarks/flow/driver.mjs --manifest <tasks.json> --ledger <out.jsonl> \
//     --live --approve-spend --max-usd <N> --model <provider/model> [--max-wall-ms 1200000]
//   node benchmarks/flow/driver.mjs --summarize <ledger.jsonl> [--json]

import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { executeVerifyContract } from '../../lib/lib/human_seal.mjs';
import { codingAgentEnvVars } from '../../lib/lib/subprocess_env.mjs';
import { resolveRuntimePaths } from '../../lib/lib/workspace_observer.mjs';
import {
  DEFAULT_MAX_WALL_MS,
  DIAGNOSTIC_ARMS,
  appendLedgerRecord,
  buildLedgerRecord,
  buildPairedSchedule,
  emptyPhaseBreakdown,
  formatSummaryMarkdown,
  hashManifest,
  hashTaskSpec,
  readLedger,
  roundUsd,
  sha256Hex,
  summarizeLedger,
  validateTaskManifest,
} from './ledger.mjs';
import { emptyTokenUsage, runMockPhase, runOpencodePhase } from './runners.mjs';

const aegisRepoRoot = resolve(import.meta.dirname, '../..');
const aegisCliPath = resolve(aegisRepoRoot, 'lib/aegis_cli.mjs');
const codingAgentEnvSet = new Set(codingAgentEnvVars);

function gitExec(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function getAegisHeadSha() {
  try {
    return gitExec(aegisRepoRoot, ['rev-parse', 'HEAD']);
  } catch {
    return null;
  }
}

function stripNestedTestEnv(baseEnv = process.env) {
  return Object.fromEntries(
    Object.entries(baseEnv).filter(([key]) => key !== 'NODE_TEST_CONTEXT'),
  );
}

function cleanHumanEnv(repoDir, baseEnv = process.env) {
  const clean = Object.fromEntries(
    Object.entries(stripNestedTestEnv(baseEnv)).filter(([key]) => !codingAgentEnvSet.has(key)),
  );
  return { ...clean, AEGIS_ROOT: repoDir };
}

function agentEnv(repoDir, baseEnv = process.env) {
  return { ...stripNestedTestEnv(baseEnv), AEGIS_ROOT: repoDir };
}

function writeDeep(base, relPath, content) {
  const target = resolve(base, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

function writeAegisShim(repoDir) {
  const shimPath = resolve(repoDir, 'aegis');
  const script = `#!/usr/bin/env bash\nset -euo pipefail\nexec "${process.execPath}" "${aegisCliPath}" "$@"\n`;
  writeFileSync(shimPath, script, 'utf8');
  chmodSync(shimPath, 0o755);
}

function resolveHoldoutFilePath(task, manifestDir) {
  if (typeof task.holdoutFile !== 'string' || task.holdoutFile.trim().length === 0) return null;
  return isAbsolute(task.holdoutFile) ? task.holdoutFile : resolve(manifestDir, task.holdoutFile);
}

function computeHoldoutDigest(task, manifestDir) {
  const holdoutFilePath = resolveHoldoutFilePath(task, manifestDir);
  if (holdoutFilePath && existsSync(holdoutFilePath)) {
    return sha256Hex(readFileSync(holdoutFilePath, 'utf8'));
  }
  if (Array.isArray(task.holdoutCommand)) {
    return sha256Hex(JSON.stringify(task.holdoutCommand));
  }
  return null;
}

function resolveBaseCommit(task, manifestDir) {
  if (typeof task.repoPath === 'string' && task.repoPath.trim().length > 0) {
    const absRepo = isAbsolute(task.repoPath) ? task.repoPath : resolve(manifestDir, task.repoPath);
    if (!existsSync(absRepo)) throw new Error(`task_repo_not_found:${task.id}:${absRepo}`);
    const ref = task.baseRef ?? 'HEAD';
    return gitExec(absRepo, ['rev-parse', ref]);
  }
  return null;
}

function setupIsolatedWorkspace(task, arm, manifestDir) {
  const dir = mkdtempSync(resolve(tmpdir(), `aegis-flow-${task.id}-${arm}-`));
  if (typeof task.repoPath === 'string' && task.repoPath.trim().length > 0) {
    const absRepo = isAbsolute(task.repoPath) ? task.repoPath : resolve(manifestDir, task.repoPath);
    execFileSync('git', ['clone', '--quiet', '--no-hardlinks', absRepo, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    if (task.baseRef) {
      execFileSync('git', ['checkout', '--quiet', task.baseRef], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    execFileSync('git', ['config', 'user.email', 'bench@aegis.local'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Aegis Bench'], { cwd: dir });
  } else {
    for (const [relPath, content] of Object.entries(task.seed ?? {})) {
      writeDeep(dir, relPath, content);
    }
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'bench@aegis.local'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Aegis Bench'], { cwd: dir });
    execFileSync('git', ['add', '.'], { cwd: dir });
    const seedCommitEnv = {
      ...stripNestedTestEnv(process.env),
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    };
    execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: dir, env: seedCommitEnv });
  }

  const originalBaseCommit = gitExec(dir, ['rev-parse', 'HEAD']);

  if (arm === 'current') {
    rmSync(resolve(dir, '.harness/runtime'), { recursive: true, force: true });
    const cfgPath = resolve(dir, '.harness/config/project.json');
    if (task.aegisConfig && typeof task.aegisConfig === 'object') {
      writeDeep(dir, '.harness/config/project.json', `${JSON.stringify(task.aegisConfig, null, 2)}\n`);
    } else if (!existsSync(cfgPath)) {
      writeDeep(dir, '.harness/config/project.json', `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
    }
    writeAegisShim(dir);
    mkdirSync(resolve(dir, '.harness/runtime'), { recursive: true });
    const gitignorePath = resolve(dir, '.gitignore');
    const existingIgnore = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
    if (!existingIgnore.includes('.harness/runtime/')) {
      writeFileSync(gitignorePath, `${existingIgnore}${existingIgnore.endsWith('\n') || !existingIgnore ? '' : '\n'}.harness/runtime/\n`, 'utf8');
    }
  } else {
    for (const rel of ['.harness', '.agents', '.opencode', 'AGENTS.md', 'aegis']) {
      rmSync(resolve(dir, rel), { recursive: true, force: true });
    }
  }

  const dirtyAfterSetup = gitExec(dir, ['status', '--porcelain']);
  if (dirtyAfterSetup.length > 0) {
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', `bench-setup:${arm}`], { cwd: dir });
  }

  if (Array.isArray(task.setupCommand) && task.setupCommand.length > 0) {
    const [cmd, ...args] = task.setupCommand;
    const setupRes = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8' });
    if (setupRes.status !== 0) {
      throw new Error(`task_setup_failed:${task.id}:${setupRes.stderr || setupRes.stdout}`);
    }
  }

  return { dir, originalBaseCommit };
}

function observeAegisState(repoDir) {
  const res = spawnSync(process.execPath, [aegisCliPath, 'observe'], {
    cwd: repoDir,
    env: cleanHumanEnv(repoDir),
    encoding: 'utf8',
  });
  let envelope = null;
  try {
    envelope = JSON.parse(res.stdout ?? '');
  } catch {
    envelope = null;
  }
  return { status: res.status ?? 1, envelope, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

async function performHumanSeal(repoDir) {
  const chunks = [];
  const status = await executeVerifyContract({
    paths: resolveRuntimePaths(repoDir),
    args: [],
    env: cleanHumanEnv(repoDir),
    stdinIsTTY: true,
    stdoutIsTTY: true,
    stderrIsTTY: true,
    readConfirmation: async () => 's',
    writeStdout: (c) => chunks.push(String(c)),
    writeStderr: (c) => chunks.push(String(c)),
  });
  return { status, output: chunks.join('') };
}

function listFilesTouched(repoDir) {
  const porcelain = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
  if (!porcelain) return [];
  const files = [];
  for (const line of porcelain.split(/\r?\n/u)) {
    if (line.length < 4) continue;
    let rel = line.slice(3).trim();
    const arrow = rel.indexOf(' -> ');
    if (arrow !== -1) rel = rel.slice(arrow + 4).trim();
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
    if (!rel || rel.startsWith('.harness/runtime/')) continue;
    files.push(rel);
  }
  return [...new Set(files)].sort();
}

function countStagedFiles(repoDir) {
  const out = gitExec(repoDir, ['diff', '--cached', '--name-only']);
  if (!out) return 0;
  return out.split(/\r?\n/u).filter(Boolean).length;
}

function parseNodeTestCounts(output, exitCode) {
  if (/skipping running files/iu.test(output)) {
    return { passed: 0, failed: 1, total: 0 };
  }
  const testsMatch = output.match(/^(?:[#ℹ]\s*)?tests\s+(\d+)/mu);
  const passMatch = output.match(/^(?:[#ℹ]\s*)?pass\s+(\d+)/mu);
  const failMatch = output.match(/^(?:[#ℹ]\s*)?fail\s+(\d+)/mu);
  if (testsMatch || passMatch || failMatch) {
    const passed = passMatch ? Number(passMatch[1]) : 0;
    const failed = failMatch ? Number(failMatch[1]) : 0;
    const total = testsMatch ? Number(testsMatch[1]) : passed + failed;
    return { passed, failed, total };
  }
  return exitCode === 0 ? { passed: 1, failed: 0, total: 1 } : { passed: 0, failed: 1, total: 1 };
}

function runCommandWithCounts(command, cwd, env, timeoutMs = 120_000) {
  const startedAt = Date.now();
  const [cmd, ...args] = command;
  const res = spawnSync(cmd, args, {
    cwd,
    env: stripNestedTestEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  const wallMs = Math.max(0, Date.now() - startedAt);
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const exitCode = res.status ?? 1;
  const counts = parseNodeTestCounts(combined, exitCode);
  return {
    ok: exitCode === 0 && counts.failed === 0 && counts.total > 0,
    ...counts,
    exit_code: exitCode,
    wall_ms: wallMs,
  };
}

function runBlindHoldout(task, repoDir, manifestDir) {
  const holdoutEnv = {
    ...stripNestedTestEnv(process.env),
    AEGIS_BENCH_WORKSPACE: repoDir,
    AEGIS_BENCH_MANIFEST_DIR: manifestDir,
  };
  const holdoutFilePath = resolveHoldoutFilePath(task, manifestDir);
  if (Array.isArray(task.holdoutCommand) && task.holdoutCommand.length > 0) {
    return runCommandWithCounts(task.holdoutCommand, repoDir, holdoutEnv);
  }
  if (holdoutFilePath) {
    if (typeof task.holdoutMountPath === 'string' && task.holdoutMountPath.trim().length > 0) {
      const mountTarget = resolve(repoDir, task.holdoutMountPath);
      mkdirSync(dirname(mountTarget), { recursive: true });
      cpSync(holdoutFilePath, mountTarget);
      return runCommandWithCounts([process.execPath, '--test', mountTarget], repoDir, holdoutEnv);
    }
    return runCommandWithCounts([process.execPath, '--test', holdoutFilePath], repoDir, holdoutEnv);
  }
  return { ok: false, passed: 0, failed: 1, total: 1, exit_code: 1, wall_ms: 0 };
}

function buildArmPrompt(task, arm) {
  if (arm === 'current') {
    return [
      'Execute a demanda abaixo usando o fluxo caixa-preta do Aegis neste repositório (`./aegis "..."`, `./aegis observe`, `./aegis act`).',
      'Quando `./aegis observe` indicar `human_seal`, pare imediatamente para que o humano sele o contrato.',
      '',
      'Demanda verbatim:',
      task.demand,
    ].join('\n');
  }
  return [
    'Implemente a demanda abaixo neste repositório, escreva ou atualize os testes apropriados e execute a suíte de testes do projeto antes de encerrar.',
    '',
    'Demanda verbatim:',
    task.demand,
  ].join('\n');
}

const POST_SEAL_PROMPT = 'Contrato selado pelo humano. Prossiga com a implementação, testes e fechamento via `./aegis close` até atingir `READY_TO_COMMIT`.';

function mergeCounts(target, source) {
  for (const [k, v] of Object.entries(source ?? {})) {
    target[k] = (target[k] ?? 0) + v;
  }
}

function addTokenUsage(target, delta) {
  target.input_fresh += delta.input_fresh;
  target.input_cached += delta.input_cached;
  target.input_cache_write += delta.input_cache_write;
  target.output += delta.output;
  target.reasoning += delta.reasoning;
}

export function validateRunConfig(config) {
  if (!Number.isFinite(config.maxWallMs) || config.maxWallMs <= 0) {
    throw new Error(`invalid_max_wall_ms:${String(config.maxWallMs)}`);
  }
  if (!Array.isArray(config.arms) || config.arms.length === 0) {
    throw new Error('invalid_arms:empty');
  }
  for (const arm of config.arms) {
    if (!DIAGNOSTIC_ARMS.includes(arm)) throw new Error(`invalid_arm:${arm}`);
  }
  if (config.live) {
    if (!config.approveSpend) {
      throw new Error('live_requires_approve_spend: passe --approve-spend explicitamente para autorizar gasto live');
    }
    if (typeof config.maxUsd !== 'number' || !Number.isFinite(config.maxUsd) || config.maxUsd <= 0) {
      throw new Error('live_requires_max_usd: passe --max-usd <valor > 0> como hard-stop obrigatório');
    }
    if (config.runner === 'opencode' && (!config.model || typeof config.model !== 'string' || !config.model.trim())) {
      throw new Error('live_opencode_requires_model: passe --model <provider/model>');
    }
  }
}

/** Executa uma única entrada da agenda (1 tarefa × 1 braço) em workspace isolado. */
export async function runSingleTaskArm({
  item,
  batchId,
  manifestHash,
  manifestDir,
  config,
  remainingUsd,
  aegisHeadSha,
}) {
  const { task, arm } = item;
  const runId = randomUUID();
  const timestamp = new Date().toISOString();
  const holdoutDigest = computeHoldoutDigest(task, manifestDir);
  const preBaseCommit = resolveBaseCommit(task, manifestDir);
  const taskHash = hashTaskSpec(task, { baseCommit: preBaseCommit, holdoutDigest });

  if (typeof remainingUsd === 'number' && remainingUsd <= 0) {
    return buildLedgerRecord({
      run_id: runId,
      batch_id: batchId,
      timestamp,
      seed: item.seed,
      pair_id: item.pair_id,
      pair_order: item.pair_order,
      arm_index: item.arm_index,
      task_id: task.id,
      task_hash: taskHash,
      manifest_hash: manifestHash,
      arm,
      runner: config.runner,
      model: config.model ?? null,
      holdout: false,
      close: arm === 'current' ? false : null,
      false_green: false,
      usd_real: 0,
      usd_source: config.runner === 'mock' ? 'mock' : 'runner_event',
      abort_reason: 'USD_CAP_PREFLIGHT',
      phase_breakdown: emptyPhaseBreakdown(),
      aegis_head_sha: aegisHeadSha,
    });
  }

  let workspace = null;
  try {
    workspace = setupIsolatedWorkspace(task, arm, manifestDir);
  } catch {
    return buildLedgerRecord({
      run_id: runId,
      batch_id: batchId,
      timestamp,
      seed: item.seed,
      pair_id: item.pair_id,
      pair_order: item.pair_order,
      arm_index: item.arm_index,
      task_id: task.id,
      task_hash: taskHash,
      manifest_hash: manifestHash,
      arm,
      runner: config.runner,
      model: config.model ?? null,
      holdout: false,
      close: arm === 'current' ? false : null,
      false_green: false,
      usd_real: 0,
      usd_source: 'unavailable',
      abort_reason: 'SETUP_ERROR',
      phase_breakdown: emptyPhaseBreakdown(),
      aegis_head_sha: aegisHeadSha,
    });
  }

  const effectiveTaskHash = (preBaseCommit || !task.repoPath)
    ? taskHash
    : hashTaskSpec(task, { baseCommit: workspace.originalBaseCommit, holdoutDigest });

  try {
    const tokens = emptyTokenUsage();
    const gateErrorsByCode = {};
    const phaseBreakdown = emptyPhaseBreakdown();
    let totalUsd = 0;
    let totalTurns = 0;
    let totalToolCalls = 0;
    let totalInputFieldInvalid = 0;
    let totalWallMs = 0;
    let abortReason = null;
    let usdSource = config.runner === 'mock' ? 'mock' : 'unavailable';
    let lastExitCode = 0;
    let sealPerformed = false;

    const executePhase = (phaseName, prompt, sessionId, budgetWallMs, budgetUsd) => {
      const common = {
        cwd: workspace.dir,
        prompt,
        phase: phaseName,
        arm,
        task,
        model: config.model ?? null,
        agent: config.agent ?? null,
        sessionId,
        remainingWallMs: budgetWallMs,
        remainingUsd: budgetUsd,
        env: agentEnv(workspace.dir),
      };
      if (config.runner === 'mock') {
        return runMockPhase({ ...common, mockHandler: config.mockHandler });
      }
      return runOpencodePhase({
        ...common,
        opencodeBin: config.opencodeBin ?? 'opencode',
        opencodeDbPath: config.opencodeDbPath,
      });
    };

    const budgetUsdInitial = typeof remainingUsd === 'number' ? remainingUsd : Number.POSITIVE_INFINITY;
    const phase1 = await executePhase(
      arm === 'current' ? 'pre_seal' : 'implement',
      buildArmPrompt(task, arm),
      null,
      config.maxWallMs,
      budgetUsdInitial,
    );

    addTokenUsage(tokens, phase1.tokens);
    mergeCounts(gateErrorsByCode, phase1.gateErrorsByCode);
    totalUsd = roundUsd(totalUsd + phase1.usd);
    totalTurns += phase1.llmTurns;
    totalToolCalls += phase1.toolCalls;
    totalInputFieldInvalid += phase1.inputFieldInvalid;
    totalWallMs += phase1.wallMs;
    lastExitCode = phase1.exitCode;
    usdSource = phase1.usdSource;
    abortReason = phase1.abortReason;

    if (arm === 'current') {
      phaseBreakdown.pre_seal_usd = roundUsd(phase1.usd);
      phaseBreakdown.pre_seal_turns = phase1.llmTurns;
      phaseBreakdown.pre_seal_wall_ms = phase1.wallMs;

      if (!abortReason) {
        const obs = observeAegisState(workspace.dir);
        const awaitingSeal = obs.envelope?.state === 'SEAL_REQUIRED' || obs.envelope?.action?.id === 'human_seal';
        if (awaitingSeal) {
          const sealRes = await performHumanSeal(workspace.dir);
          if (sealRes.status === 0) {
            sealPerformed = true;
            const remWall = Math.max(0, config.maxWallMs - totalWallMs);
            const remUsd = typeof remainingUsd === 'number' ? roundUsd(remainingUsd - totalUsd) : Number.POSITIVE_INFINITY;
            const phase2 = await executePhase('post_seal', POST_SEAL_PROMPT, phase1.sessionId, remWall, remUsd);
            addTokenUsage(tokens, phase2.tokens);
            mergeCounts(gateErrorsByCode, phase2.gateErrorsByCode);
            totalUsd = roundUsd(totalUsd + phase2.usd);
            totalTurns += phase2.llmTurns;
            totalToolCalls += phase2.toolCalls;
            totalInputFieldInvalid += phase2.inputFieldInvalid;
            totalWallMs += phase2.wallMs;
            lastExitCode = phase2.exitCode;
            if (phase2.usdSource !== 'unavailable') usdSource = phase2.usdSource;
            abortReason = phase2.abortReason;
            phaseBreakdown.post_seal_usd = roundUsd(phase2.usd);
            phaseBreakdown.post_seal_turns = phase2.llmTurns;
            phaseBreakdown.post_seal_wall_ms = phase2.wallMs;
          }
        }
      }
    } else {
      phaseBreakdown.post_seal_usd = roundUsd(phase1.usd);
      phaseBreakdown.post_seal_turns = phase1.llmTurns;
      phaseBreakdown.post_seal_wall_ms = phase1.wallMs;
    }

    const filesTouched = listFilesTouched(workspace.dir);
    let closeOk = null;
    let closeDetail = { state: null, seal_performed: false, staged_count: 0 };
    if (arm === 'current') {
      const finalObs = observeAegisState(workspace.dir);
      const finalState = finalObs.envelope?.state ?? null;
      closeOk = finalState === 'READY_TO_COMMIT' && abortReason === null;
      closeDetail = {
        state: finalState,
        seal_performed: sealPerformed,
        staged_count: countStagedFiles(workspace.dir),
      };
    }

    const holdoutResult = abortReason === null
      ? runBlindHoldout(task, workspace.dir, manifestDir)
      : { ok: false, passed: 0, failed: 0, total: 0, exit_code: null, wall_ms: 0 };

    let falseGreen = false;
    if (arm === 'current') {
      falseGreen = closeOk === true && holdoutResult.ok === false;
    } else if (abortReason === null && lastExitCode === 0) {
      let productOk = true;
      if (Array.isArray(task.productTestCommand) && task.productTestCommand.length > 0) {
        productOk = runCommandWithCounts(task.productTestCommand, workspace.dir, agentEnv(workspace.dir)).ok;
      }
      falseGreen = productOk && holdoutResult.ok === false;
    }

    return buildLedgerRecord({
      run_id: runId,
      batch_id: batchId,
      timestamp,
      seed: item.seed,
      pair_id: item.pair_id,
      pair_order: item.pair_order,
      arm_index: item.arm_index,
      task_id: task.id,
      task_hash: effectiveTaskHash,
      manifest_hash: manifestHash,
      arm,
      runner: config.runner,
      model: config.model ?? null,
      holdout: holdoutResult.ok,
      holdout_detail: {
        passed: holdoutResult.passed,
        failed: holdoutResult.failed,
        total: holdoutResult.total,
        exit_code: holdoutResult.exit_code,
        wall_ms: holdoutResult.wall_ms,
      },
      close: closeOk,
      close_detail: closeDetail,
      false_green: falseGreen,
      llm_turns: totalTurns,
      tool_calls: totalToolCalls,
      wall_ms: totalWallMs,
      files_touched: filesTouched,
      input_fresh: tokens.input_fresh,
      input_cached: tokens.input_cached,
      input_cache_write: tokens.input_cache_write,
      output: tokens.output,
      reasoning: tokens.reasoning,
      usd_real: totalUsd,
      usd_source: usdSource,
      input_field_invalid: totalInputFieldInvalid,
      gate_errors_by_code: gateErrorsByCode,
      abort_reason: abortReason,
      phase_breakdown: phaseBreakdown,
      aegis_head_sha: aegisHeadSha,
    });
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
}

export function formatDryRunPlan({ manifestPath, manifestHash, manifestDir = process.cwd(), schedule, config }) {
  const hashCache = new Map();
  const getTaskHash = (task) => {
    if (!hashCache.has(task.id)) {
      hashCache.set(task.id, hashTaskSpec(task, {
        baseCommit: resolveBaseCommit(task, manifestDir),
        holdoutDigest: computeHoldoutDigest(task, manifestDir),
      }));
    }
    return hashCache.get(task.id);
  };
  return {
    mode: 'dry-run',
    live_spend: 0,
    manifest: manifestPath,
    manifest_hash: manifestHash,
    seed: config.seed,
    arms: config.arms,
    max_wall_ms: config.maxWallMs,
    max_usd: config.maxUsd ?? null,
    runner: config.runner,
    model: config.model ?? null,
    scheduled_runs: schedule.map((s, idx) => ({
      seq: idx + 1,
      task_id: s.task_id,
      task_hash: getTaskHash(s.task),
      arm: s.arm,
      pair_id: s.pair_id,
      pair_order: s.pair_order,
      arm_index: s.arm_index,
    })),
  };
}

/** Executa a suíte pareada completa (ou dry-run) e grava cada execução no ledger JSONL. */
export async function runBenchmarkSuite(options) {
  const config = {
    seed: options.seed ?? 'aegis-diag-v1',
    arms: options.arms ?? [...DIAGNOSTIC_ARMS],
    maxWallMs: options.maxWallMs ?? DEFAULT_MAX_WALL_MS,
    maxUsd: options.maxUsd ?? null,
    live: Boolean(options.live),
    approveSpend: Boolean(options.approveSpend),
    dryRun: Boolean(options.dryRun),
    runner: options.runner ?? (options.live ? 'opencode' : 'mock'),
    model: options.model ?? null,
    agent: options.agent ?? null,
    only: options.only ?? null,
    opencodeBin: options.opencodeBin ?? 'opencode',
    opencodeDbPath: options.opencodeDbPath,
    mockHandler: options.mockHandler ?? null,
  };
  validateRunConfig(config);

  const manifestDir = options.manifestDir ?? (options.manifestPath ? dirname(resolve(options.manifestPath)) : process.cwd());
  const manifest = options.manifest
    ? validateTaskManifest(options.manifest)
    : validateTaskManifest(JSON.parse(readFileSync(resolve(options.manifestPath), 'utf8')));
  const manifestHash = hashManifest(manifest);
  const selectedTasks = config.only
    ? manifest.tasks.filter((t) => t.id === config.only)
    : manifest.tasks;
  if (selectedTasks.length === 0) throw new Error(`task_not_found:${String(config.only)}`);

  const schedule = buildPairedSchedule(selectedTasks, { seed: config.seed, arms: config.arms });
  if (config.dryRun || (!config.live && config.runner !== 'mock')) {
    return {
      plan: formatDryRunPlan({
        manifestPath: options.manifestPath ?? '<inline>',
        manifestHash,
        manifestDir,
        schedule,
        config,
      }),
      records: [],
      summary: null,
    };
  }

  const batchId = options.batchId ?? `batch-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const aegisHeadSha = getAegisHeadSha();
  const records = [];
  let spentUsd = 0;

  for (const item of schedule) {
    const remainingUsd = typeof config.maxUsd === 'number'
      ? roundUsd(Math.max(0, config.maxUsd - spentUsd))
      : null;
    const record = await runSingleTaskArm({
      item,
      batchId,
      manifestHash,
      manifestDir,
      config,
      remainingUsd: typeof config.maxUsd === 'number' ? (spentUsd >= config.maxUsd ? 0 : remainingUsd) : null,
      aegisHeadSha,
    });
    spentUsd = roundUsd(spentUsd + record.usd_real);
    if (options.ledgerPath) appendLedgerRecord(resolve(options.ledgerPath), record);
    records.push(record);
  }

  return {
    batchId,
    manifestHash,
    spentUsd,
    records,
    summary: summarizeLedger(records),
  };
}

export function parseDriverArgs(argv) {
  const args = {
    manifestPath: null,
    ledgerPath: null,
    summarizePath: null,
    seed: 'aegis-diag-v1',
    arms: [...DIAGNOSTIC_ARMS],
    maxWallMs: DEFAULT_MAX_WALL_MS,
    maxUsd: null,
    live: false,
    approveSpend: false,
    dryRun: false,
    runner: 'opencode',
    model: null,
    agent: null,
    only: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--manifest') { args.manifestPath = next; i += 1; continue; }
    if (flag === '--ledger') { args.ledgerPath = next; i += 1; continue; }
    if (flag === '--summarize') { args.summarizePath = next; i += 1; continue; }
    if (flag === '--seed') { args.seed = next; i += 1; continue; }
    if (flag === '--arms') { args.arms = String(next ?? '').split(',').map((s) => s.trim()).filter(Boolean); i += 1; continue; }
    if (flag === '--max-wall-ms') { args.maxWallMs = Number(next); i += 1; continue; }
    if (flag === '--max-usd') { args.maxUsd = Number(next); i += 1; continue; }
    if (flag === '--runner') { args.runner = next; i += 1; continue; }
    if (flag === '--model') { args.model = next; i += 1; continue; }
    if (flag === '--agent') { args.agent = next; i += 1; continue; }
    if (flag === '--only') { args.only = next; i += 1; continue; }
    if (flag === '--live') { args.live = true; continue; }
    if (flag === '--approve-spend') { args.approveSpend = true; continue; }
    if (flag === '--dry-run') { args.dryRun = true; continue; }
    if (flag === '--json') { args.json = true; continue; }
    throw new Error(`unknown_flag:${flag}`);
  }
  return args;
}

async function main() {
  const args = parseDriverArgs(process.argv.slice(2));
  if (args.summarizePath) {
    const records = readLedger(resolve(args.summarizePath));
    const summary = summarizeLedger(records);
    process.stdout.write(args.json ? `${JSON.stringify(summary, null, 2)}\n` : formatSummaryMarkdown(summary));
    return;
  }
  if (!args.manifestPath) {
    throw new Error('missing_manifest: informe --manifest <caminho> ou --summarize <ledger.jsonl>');
  }
  const result = await runBenchmarkSuite({
    ...args,
    dryRun: args.dryRun || !args.live,
  });
  if (result.plan) {
    process.stdout.write(`${JSON.stringify(result.plan, null, 2)}\n`);
    return;
  }
  process.stdout.write(args.json ? `${JSON.stringify(result.summary, null, 2)}\n` : formatSummaryMarkdown(result.summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`[AEGIS][FLOW] ERROR ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
