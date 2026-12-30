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
import { injectEnvelope } from '../../lib/lib/brief_injection.mjs';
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
import { closeZenMcpClients, emptyTokenUsage, runMockPhase, runOpencodePhase, runZenPhase } from './runners.mjs';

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

function setupIsolatedWorkspace(task, arm, manifestDir, config = {}) {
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
    // Benchmark honesto: projeto configurado com reviewer independente
    // nomeado (como um projeto real configurado); sem isso, risco alto
    // abandona em configure_reviewer e invalida a medição de transporte.
    // A atestação continua sendo do ator projetado; independência real
    // de sessão não é provada por este instrumento.
    let projectConfig = { sourceRoots: ['src'] };
    if (existsSync(cfgPath)) {
      try { projectConfig = { ...projectConfig, ...JSON.parse(readFileSync(cfgPath, 'utf8')) }; } catch { /* config inválida: usa padrão */ }
    }
    if (task.aegisConfig && typeof task.aegisConfig === 'object') {
      projectConfig = { ...projectConfig, ...task.aegisConfig };
    }
    projectConfig.independentReviewerId ??= 'bench-independent-reviewer';
    if (config.systemContractDraft) projectConfig.systemContractDraft = true;
    writeDeep(dir, '.harness/config/project.json', `${JSON.stringify(projectConfig, null, 2)}\n`);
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

function buildArmPrompt(task, arm, useMcp = false) {
  if (arm === 'current' && useMcp) {
    return [
      'Execute a demanda abaixo usando o fluxo caixa-preta do Aegis neste repositório somente pelas ferramentas MCP `aegis_observe` e `aegis_act` (nunca `./aegis` via bash).',
      'A resposta de `aegis_act` já é o próximo envelope; não faça polling de `aegis_observe` entre ações. Encadeie passos já decididos com `then:[{action,payload}]` numa chamada só.',
      'Se houver `context.systemDraft`, aceite com `{acceptDraft:true}` ou edite só deltas materiais em `edits`; não reautore o contrato nem implemente antes do selo.',
      'Quando o envelope indicar `human_seal`, pare imediatamente para que o humano sele o contrato.',
      '',
      'Demanda verbatim:',
      task.demand,
    ].join('\n');
  }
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
const POST_SEAL_PROMPT_MCP = 'Contrato selado pelo humano. Prossiga com a implementação, testes e fechamento via ferramenta MCP `aegis_act` (ação `close`, encadeando `then` quando já decidido) até atingir `READY_TO_COMMIT` ou `actor=done`. Nunca rode `./aegis` via bash. Economize turnos: agrupe leituras/escritas independentes no mesmo turno, edite com write_file (não scripts bash de patch), rode testes focais uma vez por hipótese e chame close imediatamente quando verdes.';
export const POST_SEAL_ESCALATION_PROMPT = 'Orçamento de fase pós-selo atingido. Pare de explorar: agrupe as edições restantes num turno, rode o teste focal uma vez e chame close em seguida. Se houver lacuna material, use a ação legal ask_user; não faça polling nem rode a suíte repetidamente sem mudança.';

// Scaffold de testes próprios derivado dos cenários selados: cada cenário
// vira um teste AC nomeado com given/when/then literais. O modelo barato
// não inventa a régua fraca que depois fecha verde falso; ele preenche
// asserções contra a cláusula. Host/driver, não enfraquece selo/checker.
export function buildScenarioTestScaffold(contract) {
  const scenarios = Array.isArray(contract?.scenarios) ? contract.scenarios : [];
  if (!scenarios.length) return '';
  const lines = scenarios.map((sc, i) => {
    const [kind, title, given, when, then] = Array.isArray(sc)
      ? sc
      : [sc?.kind, sc?.title, sc?.given, sc?.when, sc?.then];
    return `- AC-${i + 1} [${kind ?? 'main'}] ${title ?? ''}: dado ${given ?? ''}; quando ${when ?? ''}; então ${then ?? ''}. Nome exato do teste: "AC-${i + 1} ${title ?? ''}".`;
  });
  return [
    'Scaffold obrigatório de testes próprios (derivado dos cenários selados):',
    ...lines,
    'Antes de close: crie/atualize um teste próprio por AC acima com o nome exato, asserção literal do "então" (não tautologia), rode o teste focal e só chame close com todos os AC verdes. Se um AC não puder ser testado, declare isso via ask_user em vez de fechar.',
  ].join('\n');
}


// --- Guarantee stack v2 -------------------------------------------------
// Preço maior só se justifica se comprar garantia demonstrável E fidelidade.
// 1) Gate executável do sistema: testes AC precisam morder — falhar com o
//    produto revertido à base (red-on-base) ou matar mutante do diff.
//    Teste que passa na base e sobrevive a mutação é tautologia/preservação
//    fraca: incerteza, não prova.
// 2) Diff-review independente em sessão fresca, sem ferramentas, só
//    demanda+contrato+diff. Quem implementa não atesta o próprio diff.
// 3) Incerteza (gate fraco, review uncertain/reject, gate errors, cauda
//    pós-selo) escala reparo para modelo capaz antes de aceitar close.
// 4) Tier por valor: tarefa fácil/baixo risco usa review barato e teto
//    pós-selo menor; risco/valor alto usa review capaz.
// 5) Ambíguo já vai para ask_user no system-draft; aqui vira abandono
//    visível registrado, nunca close verde.
const HIGH_VALUE_RE = /\b(auth|session|sess[aã]o|cookie|admin|senha|password|secret|token|credential|permission|rbac|pagamento|payment|billing|refund|migration|migra[cç][aã]o|delete|excluir|produ[cç][aã]o|deploy|criptograf)/iu;
export function classifyGuaranteeTier(task, contract) {
  const demand = String(task?.demand ?? '');
  const scenarios = Array.isArray(contract?.scenarios) ? contract.scenarios.length : 0;
  const files = Array.isArray(contract?.authorizedFiles) ? contract.authorizedFiles.length : 0;
  const seedFiles = task?.seed ? Object.keys(task.seed).length : 0;
  if (contract?.risk === 'high' || HIGH_VALUE_RE.test(demand) || files > 5 || demand.length > 1400) return 'high';
  // Iter9 (decisão Rafael 2026-12-26): light saiu do Aegis. Tarefa trivial
  // é 'check' — sem contrato, selo ou cerimônia, só implementação + check
  // executável do sistema. Aegis (contrato/selo/garantia) é standard/high.
  if (/\b(document\w*|readme|refator\w*)/iu.test(demand) && demand.length < 1000 && files <= 5) return 'check';
  if (seedFiles > 0 && seedFiles <= 6 && demand.length < 750 && scenarios <= 4 && files <= 4) return 'check';
  return 'standard';
}
// Aceite da garantia: gate + probe conclusivo verde E verdict pass.
// Reject/uncertain nunca é derrubado por probe verde (furo mix-03):
// reject sem falha concreta vai a adjudicação/reparo, não a close.
export function guaranteeAccepted({ gateOk, probeOk, probeInconclusive, verdict }) {
  return Boolean(gateOk && probeOk && !probeInconclusive && verdict === 'pass');
}
export function parseReviewVerdict(text) {
  const raw = String(text ?? '');
  const match = raw.match(/\{[\s\S]*\}/u);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      const verdict = ['pass', 'reject', 'uncertain'].includes(parsed.verdict) ? parsed.verdict : 'uncertain';
      const findings = Array.isArray(parsed.findings) ? parsed.findings.map(String).slice(0, 8) : [];
      return { verdict, findings, confidence: typeof parsed.confidence === 'number' ? parsed.confidence : null, probe: typeof parsed.probe === 'string' ? parsed.probe.slice(0, 6000) : null };
    } catch { /* cai para uncertain */ }
  }
  const verdictMatch = raw.match(/"verdict"\s*:\s*"(pass|reject|uncertain)"/u);
  if (verdictMatch) {
    const findings = [...raw.matchAll(/"findings"\s*:\s*\[([\s\S]*?)\]/gu)]
      .flatMap((m) => [...m[1].matchAll(/"((?:\\.|[^"\\])*)"/gu)].map((x) => x[1])).slice(0, 8);
    return { verdict: verdictMatch[1], findings, confidence: null, probe: null };
  }
  return { verdict: 'uncertain', findings: ['reviewer nao retornou JSON valido'], confidence: null, probe: null };
}
function gitText(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  return res.status === 0 ? (res.stdout ?? '') : '';
}
function changedFilesVsHead(repoDir) {
  const tracked = gitText(repoDir, ['diff', '--name-only', 'HEAD']).split(/\r?\n/u).filter(Boolean);
  const untracked = gitText(repoDir, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/u).filter(Boolean);
  return [...new Set([...tracked, ...untracked])].filter((f) => !f.startsWith('.harness/') && f !== 'aegis' && f !== '.gitignore').sort();
}
const isTestPath = (p) => /\.(?:test|spec)\.[A-Za-z0-9]+$/u.test(p);
function copyWorkspaceForGate(repoDir) {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-gate-'));
  cpSync(repoDir, dir, { recursive: true, filter: (src) => !src.includes('/.git/') && !src.endsWith('/.git') && !src.includes('/.harness/runtime') && !src.includes('/node_modules') });
  return dir;
}
function runChangedTests(dir, testFiles) {
  if (!testFiles.length) return { ok: false, passed: 0, failed: 0, total: 0 };
  return runCommandWithCounts([process.execPath, '--test', ...testFiles], dir, stripNestedTestEnv(process.env), 60_000);
}
function mutateSource(source) {
  const mutations = [];
  const rules = [
    [/===/u, '!=='], [/!==/u, '==='], [/>=/u, '<'], [/<=/u, '>'],
    [/&&/u, '||'], [/\|\|/u, '&&'], [/\btrue\b/u, 'false'], [/\bfalse\b/u, 'true'],
    [/\+ 1\b/u, '+ 2'], [/- 1\b/u, '- 2'], [/\b0\b/u, '1'], [/\b1\b/u, '2'],
  ];
  for (const [re, replacement] of rules) {
    if (re.test(source)) mutations.push(source.replace(re, replacement));
    if (mutations.length >= 6) break;
  }
  return mutations;
}
export function runSystemScenarioGate(repoDir, contract) {
  const changed = changedFilesVsHead(repoDir);
  const testFiles = changed.filter(isTestPath);
  const productFiles = changed.filter((f) => !isTestPath(f));
  const scenarios = Array.isArray(contract?.scenarios) ? contract.scenarios : [];
  const testText = testFiles.map((f) => { try { return readFileSync(resolve(repoDir, f), 'utf8'); } catch { return ''; } }).join('\n');
  const acPresent = scenarios.map((_, i) => testText.includes(`AC-${i + 1}`));
  const current = runChangedTests(repoDir, testFiles);
  let redOnBase = false; let baseCounts = null;
  if (testFiles.length && productFiles.length) {
    const dir = copyWorkspaceForGate(repoDir);
    try {
      for (const f of productFiles) {
        const base = gitText(repoDir, ['show', `HEAD:${f}`]);
        const target = resolve(dir, f);
        if (base) { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, base, 'utf8'); }
        else rmSync(target, { force: true });
      }
      baseCounts = runChangedTests(dir, testFiles);
      redOnBase = baseCounts.failed > 0;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  let mutantsTried = 0; let mutantsKilled = 0;
  if (!redOnBase && testFiles.length) {
    outer: for (const f of productFiles.filter((p) => /\.(?:mjs|cjs|js|ts)$/u.test(p))) {
      let source = '';
      try { source = readFileSync(resolve(repoDir, f), 'utf8'); } catch { continue; }
      for (const mutated of mutateSource(source)) {
        const dir = copyWorkspaceForGate(repoDir);
        try {
          writeFileSync(resolve(dir, f), mutated, 'utf8');
          mutantsTried += 1;
          if (runChangedTests(dir, testFiles).failed > 0) mutantsKilled += 1;
        } finally { rmSync(dir, { recursive: true, force: true }); }
        if (mutantsTried >= 6) break outer;
      }
    }
  }
  const bites = redOnBase || mutantsKilled > 0;
  return {
    ok: current.ok && bites && acPresent.every(Boolean),
    current_green: current.ok, current_counts: { passed: current.passed, failed: current.failed, total: current.total },
    red_on_base: redOnBase, base_failed: baseCounts?.failed ?? null,
    mutants_tried: mutantsTried, mutants_killed: mutantsKilled,
    ac_present: acPresent, changed_files: changed, test_files: testFiles,
    uncertainty: !bites || !acPresent.every(Boolean),
  };
}

const PROBE_FORBIDDEN = /node:fs|node:child_process|node:net|node:http|process\.|fetch\s*\(|require\s*\(|eval\s*\(|Function\s*\(/u;
export function validateReviewerProbe(probe) {
  if (typeof probe !== 'string' || probe.trim().length < 40) return { ok: false, reason: 'probe_missing_or_short' };
  if (probe.length > 6000) return { ok: false, reason: 'probe_too_long' };
  if (PROBE_FORBIDDEN.test(probe)) return { ok: false, reason: 'probe_forbidden_api' };
  const imports = [...probe.matchAll(/from\s+['"]([^'"]+)['"]/gu)].map((m) => m[1]);
  if (!imports.length || imports.some((i) => !(i.startsWith('./') || i.startsWith('node:test') || i.startsWith('node:assert')))) {
    return { ok: false, reason: 'probe_import_not_allowed' };
  }
  if (!imports.some((i) => i.startsWith('./'))) return { ok: false, reason: 'probe_no_product_import' };
  return { ok: true, reason: null };
}
function runProbeInCopy(repoDir, probe, revertProductToBase) {
  const dir = copyWorkspaceForGate(repoDir);
  try {
    if (revertProductToBase) {
      for (const f of changedFilesVsHead(repoDir).filter((x) => !isTestPath(x))) {
        const base = gitText(repoDir, ['show', `HEAD:${f}`]);
        const target = resolve(dir, f);
        if (base) { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, base, 'utf8'); }
        else rmSync(target, { force: true });
      }
    }
    writeFileSync(resolve(dir, 'reviewer-probe.test.mjs'), probe, 'utf8');
    const res = spawnSync(process.execPath, ['--test', 'reviewer-probe.test.mjs'], {
      cwd: dir, env: stripNestedTestEnv(process.env), encoding: 'utf8', timeout: 30_000,
    });
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    const counts = parseNodeTestCounts(out, res.status ?? 1);
    return { ok: (res.status ?? 1) === 0 && counts.failed === 0 && counts.total > 0, ...counts,
      failure_excerpt: out.split(/\r?\n/u).filter((l) => /fail|error|assert|expected|actual|✖|not ok/iu.test(l)).slice(0, 12).join('\n').slice(0, 1500) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
export function runReviewerProbe(repoDir, probe) {
  const validation = validateReviewerProbe(probe);
  if (!validation.ok) return { ran: false, valid: false, reason: validation.reason, ok_current: false, bites_base: false, concrete_failure: null };
  const current = runProbeInCopy(repoDir, probe, false);
  const base = runProbeInCopy(repoDir, probe, true);
  return { ran: true, valid: true, reason: null, ok_current: current.ok, bites_base: !base.ok,
    current_counts: { passed: current.passed, failed: current.failed, total: current.total },
    concrete_failure: current.ok ? null : (current.failure_excerpt || 'probe falhou sem excerpt') };
}
// Iter8 light: probe derivado pelo sistema dos AC selados, sem turno de
// reviewer. Concreto = teste AC falhando ou AC ausente; gate fraco (não
// morde base/mutante) é inconclusivo -> parada visível, sem reparo pago.
export function systemAcProbe(gate) {
  const acMissing = (gate.ac_present ?? []).map((ok, i) => (ok ? null : `AC-${i + 1}`)).filter(Boolean);
  const concrete = !gate.current_green
    ? `Testes AC falhando no diff (${gate.current_counts?.failed ?? '?'} falhas); corrija produto/teste até verde.`
    : acMissing.length ? `Testes AC ausentes: ${acMissing.join(', ')}; crie teste por AC com nome exato.` : null;
  return { ran: true, valid: true, source: 'system_ac', ok_current: gate.current_green && !acMissing.length,
    bites_base: Boolean(gate.red_on_base || gate.mutants_killed > 0),
    current_counts: gate.current_counts ?? { passed: 0, failed: 0, total: 0 }, concrete_failure: concrete };
}
export function collectReviewDiff(repoDir) {
  const diff = gitText(repoDir, ['diff', 'HEAD', '--', '.', ':(exclude).harness', ':(exclude)aegis']);
  const untracked = gitText(repoDir, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/u)
    .filter((f) => f && !f.startsWith('.harness/') && f !== 'aegis');
  const extra = untracked.map((f) => {
    let content = '';
    try { content = readFileSync(resolve(repoDir, f), 'utf8').slice(0, 6000); } catch { content = ''; }
    return `\n--- arquivo novo ${f} ---\n${content}`;
  }).join('\n');
  return `${diff}\n${extra}`.slice(0, 14000);
}
export function buildIndependentReviewPrompt({ task, contract, diff, gate }) {
  return [
    'Você é reviewer independente. Não implementou este diff. Julgue só pela demanda verbatim, contrato selado e diff abaixo.',
    'Derive mentalmente 3 verificações concretas entrada->saída das cláusulas mais arriscadas e confira o diff contra elas. Procure: cláusula da demanda não cumprida, literal/ordem/limite errado, segredo exposto, escopo fora do contrato, teste AC tautológico ou que não prova o então, regressão de comportamento preservado.',
    'Responda SOMENTE JSON: {"verdict":"pass|reject|uncertain","confidence":0.0,"findings":["..."],"probe":"<codigo de teste node:test>"}. O probe é OBRIGATÓRIO: teste executável curto (node:test + node:assert/strict) importando o produto por caminho relativo à raiz do repo (ex ./src/x.mjs), exercitando as cláusulas mais arriscadas com pelo menos 3 testes entrada->saída literais da demanda, incluindo fronteira/limite e caso que um teste tautológico mascararia. Sem fs, rede, process, env ou child_process. O sistema roda o probe; falha concreta manda reparo, reject nunca e derrubado por probe verde: vai a adjudicacao/reparo. Reject só com defeito que o probe deve expor.',
    '', 'Demanda verbatim:', task.demand,
    '', 'Contrato selado slim:', JSON.stringify(slimContract(contract ?? {})).slice(0, 6000),
    '', 'Gate executável do sistema:', JSON.stringify(gate ?? {}),
    '', 'Diff:', diff,
  ].join('\n');
}

export function readSealedContract(repoDir) {
  const contractPath = resolve(repoDir, '.harness/runtime/contract.json');
  if (!existsSync(contractPath)) return null;
  try { return JSON.parse(readFileSync(contractPath, 'utf8')); } catch { return null; }
}

// Sessão fresca pós-selo (instrumento/host): nova sessão só com material
// normativo — demanda verbatim, contrato selado e envelope vigente
// (allowedWrites/expectedTestNames/revision). Cerimônia pré-selo não é
// relida a cada turno de implementação.
// Iter9: peso por turno — só o normativo que decide a implementação.
// Contrato slim: cenários/arquivos/risco; envelope slim: estado/ação/
// escritas permitidas/testes esperados/revisão. Demanda verbatim intacta
// (normativa, nunca comprimida). O resto é relido via observe se preciso.
export function slimContract(contract) {
  if (!contract || typeof contract !== 'object') return {};
  const out = {};
  for (const k of ['scenarios', 'authorizedFiles', 'risk', 'demand']) if (contract[k] !== undefined) out[k] = contract[k];
  return out;
}
export function slimEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') return {};
  const out = {};
  for (const k of ['state', 'action', 'allowedWrites', 'expectedTestNames', 'revision', 'actor']) if (envelope[k] !== undefined) out[k] = envelope[k];
  return out;
}
export function buildFreshPostSealPrompt({ task, repoDir, useMcp = false }) {
  const contract = readSealedContract(repoDir) ?? {};
  const envelope = observeAegisState(repoDir).envelope ?? {};
  return [
    useMcp ? POST_SEAL_PROMPT_MCP : POST_SEAL_PROMPT,
    '',
    'Demanda verbatim:',
    task.demand,
    '',
    'Contrato selado slim (normativo):',
    JSON.stringify(slimContract(contract)),
    '',
    'Envelope vigente pós-selo slim (normativo):',
    JSON.stringify(slimEnvelope(envelope)),
  ].join('\n');
}

// Check 1 (instrumento): REVIEW_REQUIRED é estado normal pré-selo. Se o
// modelo encerra a fase sem tool call nesse estado, o driver antigo matava
// o run por regra de parada. Um único nudge continua a mesma sessão apenas
// quando a ação legal projetada é attest_review; configure_reviewer é
// decisão humana e nunca recebe nudge para o modelo se auto-configurar.
export function shouldNudgeReviewRequired(envelope) {
  return envelope?.state === 'REVIEW_REQUIRED' && envelope?.action?.id === 'attest_review';
}

export const REVIEW_REQUIRED_NUDGE_PROMPT_MCP = [
  'Continuação de instrumento: o estado atual é `REVIEW_REQUIRED` e a única ação legal projetada é `attest_review`.',
  'Não encerre ainda. Chame `aegis_observe` para obter revisão e ação vigentes e depois execute somente essa ação legal via `aegis_act`, usando exatamente o schema/contexto projetados.',
  'Não implemente código de produto antes do selo. Quando o estado passar a `SEAL_REQUIRED` ou a ação for `human_seal`, pare imediatamente para o humano selar.',
].join('\n');

export const REVIEW_REQUIRED_NUDGE_PROMPT = [
  'Continuação de instrumento: o estado atual é `REVIEW_REQUIRED` e a única ação legal projetada é `attest_review`.',
  'Não encerre ainda. Execute `./aegis observe` para obter revisão e ação vigentes e depois execute somente essa ação legal via `./aegis act`, usando exatamente o schema/contexto projetados.',
  'Não implemente código de produto antes do selo. Quando o estado passar a `SEAL_REQUIRED` ou a ação for `human_seal`, pare imediatamente para o humano selar.',
].join('\n');

function mergePhaseResults(first, second) {
  const tokens = emptyTokenUsage();
  addTokenUsage(tokens, first.tokens);
  addTokenUsage(tokens, second.tokens);
  const gateErrorsByCode = {};
  mergeCounts(gateErrorsByCode, first.gateErrorsByCode);
  mergeCounts(gateErrorsByCode, second.gateErrorsByCode);
  return {
    ...second,
    tokens,
    gateErrorsByCode,
    usd: roundUsd(first.usd + second.usd),
    allowanceUsd: roundUsd((first.allowanceUsd ?? 0) + (second.allowanceUsd ?? 0)),
    listCostUsd: roundUsd((first.listCostUsd ?? 0) + (second.listCostUsd ?? 0)),
    cashCostUsd: roundUsd((first.cashCostUsd ?? 0) + (second.cashCostUsd ?? 0)),
    billingSource: second.billingSource ?? first.billingSource ?? null,
    usdSource: second.usdSource !== 'unavailable' ? second.usdSource : first.usdSource,
    llmTurns: first.llmTurns + second.llmTurns,
    toolCalls: first.toolCalls + second.toolCalls,
    inputFieldInvalid: first.inputFieldInvalid + second.inputFieldInvalid,
    wallMs: first.wallMs + second.wallMs,
    turnLog: [...(first.turnLog ?? []), ...(second.turnLog ?? [])],
    stderr: `${first.stderr ?? ''}${second.stderr ?? ''}`,
    hostInterrupted: Boolean(first.hostInterrupted || second.hostInterrupted),
    escalationInjected: Boolean(first.escalationInjected || second.escalationInjected),
  };
}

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
    if ((config.runner === 'opencode' || config.runner === 'zen' || config.runner === 'zen-mcp') && (!config.model || typeof config.model !== 'string' || !config.model.trim())) {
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
    workspace = setupIsolatedWorkspace(task, arm, manifestDir, config);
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
    let postSealEscalationInjected = false;
    let guaranteeDetail = null;
    let guaranteeRejected = false;
    let guaranteeTier = null;
    const checkOnly = arm === 'current' && config.guaranteeStack && !config.systemProbeLean && classifyGuaranteeTier(task, null) === 'check';
    let postSealBudgetStop = false;
    const turnLog = [];
    const providerErrors = [];
    const noteProviderError = (phase) => { if (phase?.stderr) providerErrors.push(String(phase.stderr).trim()); };

    const executePhase = (phaseName, prompt, sessionId, budgetWallMs, budgetUsd, overrides = {}) => {
      const common = {
        cwd: workspace.dir,
        prompt,
        phase: phaseName,
        arm,
        task,
        model: overrides.model ?? config.model ?? null,
        agent: config.agent ?? null,
        sessionId,
        remainingWallMs: budgetWallMs,
        remainingUsd: budgetUsd,
        env: agentEnv(workspace.dir),
      };
      if (config.runner === 'mock') {
        return runMockPhase({ ...common, mockHandler: config.mockHandler });
      }
      if (config.runner === 'zen' || config.runner === 'zen-mcp') {
        return runZenPhase({
          ...common,
          zenBridgePath: config.zenBridgePath,
          useMcp: config.runner === 'zen-mcp' && arm === 'current' && !overrides.noTools,
          noTools: Boolean(overrides.noTools),
          systemPrompt: overrides.systemPrompt ?? null,
          escalateAfterTurns: phaseName === 'post_seal' && arm === 'current' && !config.postSealStack ? 12 : null,
          escalationPrompt: POST_SEAL_ESCALATION_PROMPT,
          maxTurns: overrides.maxTurns ?? null,
          maxTokens: overrides.maxTokens ?? null,
        });
      }
      return runOpencodePhase({
        ...common,
        opencodeBin: config.opencodeBin ?? 'opencode',
        opencodeDbPath: config.opencodeDbPath,
      });
    };

    const budgetUsdInitial = typeof remainingUsd === 'number' ? remainingUsd : Number.POSITIVE_INFINITY;
    // E2/C2: host real (PreInvocation) pré-injeta brief/envelope antes do
    // 1º turno; driver live simula esse host via produto, sem stub.
    let armPrompt = checkOnly
      ? buildArmPrompt(task, 'no_aegis', false)
      : buildArmPrompt(task, arm, config.runner === 'zen-mcp' && arm === 'current');
    if (arm === 'current' && !checkOnly && config.live && config.runner !== 'mock') {
      const injected = injectEnvelope(workspace.dir, task.demand);
      if (injected) armPrompt = `${armPrompt}\n\n${injected}`;
    }
    if (arm === 'current' && !checkOnly && config.systemProbeLean) {
      armPrompt += '\n\nPré-selo enxuto: aceite o system contract draft como está (acceptDraft), não reautore contrato, não explore código além do arquivo nomeado, pare no human_seal. Máximo de turnos pré-selo imposto pelo sistema.';
    }
    let phase1 = await executePhase(
      checkOnly ? 'check_only' : arm === 'current' ? 'pre_seal' : 'implement',
      armPrompt,
      null,
      config.maxWallMs,
      budgetUsdInitial,
      (arm === 'current' && !checkOnly && config.systemProbeLean) ? { maxTurns: 4 } : {},
    );

    let reviewNudgePerformed = false;
    let reviewNudgeSkippedReason = null;
    if (arm === 'current' && !checkOnly && !phase1.abortReason) {
      const obsAfterPreSeal = observeAegisState(workspace.dir);
      if (shouldNudgeReviewRequired(obsAfterPreSeal.envelope)) {
        reviewNudgePerformed = true;
        const remWall = Math.max(0, config.maxWallMs - phase1.wallMs);
        const remUsd = typeof remainingUsd === 'number'
          ? roundUsd(remainingUsd - phase1.usd)
          : Number.POSITIVE_INFINITY;
        const nudgePhase = await executePhase(
          'pre_seal_nudge',
          config.runner === 'zen-mcp' ? REVIEW_REQUIRED_NUDGE_PROMPT_MCP : REVIEW_REQUIRED_NUDGE_PROMPT,
          phase1.sessionId,
          remWall,
          remUsd,
        );
        phase1 = mergePhaseResults(phase1, nudgePhase);
      } else if (obsAfterPreSeal.envelope?.state === 'REVIEW_REQUIRED') {
        reviewNudgeSkippedReason = `legal_action:${obsAfterPreSeal.envelope?.action?.id ?? 'none'}`;
      }
    }

    if (Array.isArray(phase1.turnLog)) turnLog.push(...phase1.turnLog);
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
    noteProviderError(phase1);

    if (arm === 'current' && !checkOnly) {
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
            const freshPostSeal = Boolean(config.freshPostSealSession);
            const sealedContract = readSealedContract(workspace.dir);
            guaranteeTier = classifyGuaranteeTier(task, sealedContract);
            const scaffold = (config.postSealStack || config.guaranteeStack) ? buildScenarioTestScaffold(sealedContract) : '';
            const basePhase2Prompt = freshPostSeal
              ? buildFreshPostSealPrompt({ task, repoDir: workspace.dir, useMcp: config.runner === 'zen-mcp' })
              : (config.runner === 'zen-mcp' ? POST_SEAL_PROMPT_MCP : POST_SEAL_PROMPT);
            const phase2Prompt = scaffold ? `${basePhase2Prompt}\n\n${scaffold}` : basePhase2Prompt;
            let phase2 = await executePhase('post_seal', phase2Prompt, freshPostSeal ? null : phase1.sessionId, remWall, remUsd,
              (config.postSealStack || config.guaranteeStack) ? { maxTurns: guaranteeTier === 'high' ? 10 : 8 } : {});
            // Orçamento de fase real: GLM para em 12 turnos pós-selo. Se não
            // fechou, escala a implementação (mesma sessão/selo/escopo) para
            // o modelo mais capaz; cerimônia já foi GLM. Não é prompt: é corte.
            if ((config.postSealStack || config.guaranteeStack) && !phase2.abortReason && !phase2.hostInterrupted) {
              const midObs = observeAegisState(workspace.dir);
              if (midObs.envelope?.state !== 'READY_TO_COMMIT') {
                postSealEscalationInjected = true;
                const escWall = Math.max(0, config.maxWallMs - totalWallMs - phase2.wallMs);
                const escUsd = typeof remainingUsd === 'number' ? roundUsd(remainingUsd - totalUsd - phase2.usd) : Number.POSITIVE_INFINITY;
                const escPrompt = [
                  'Escalação de orçamento pós-selo: o modelo anterior atingiu o orçamento de turnos sem fechar. Você assume a implementação na mesma sessão, mesmo contrato selado, mesmo escopo.',
                  'Pare de explorar. Confira o scaffold AC, corrija só o que falta, rode o teste focal uma vez por hipótese e chame close via aegis_act quando os AC estiverem verdes.',
                  scaffold,
                ].filter(Boolean).join('\n\n');
                const escPhase = await executePhase('post_seal_escalation', escPrompt, phase2.sessionId, escWall, escUsd,
                  { model: config.reviewerModel ? config.model : (guaranteeTier === 'high' ? (config.escalationModel ?? 'deepseek-v4.1-flash') : config.model), maxTurns: 6 });
                phase2 = mergePhaseResults(phase2, escPhase);
                phase2.escalatedToModel = config.reviewerModel ? config.model : (guaranteeTier === 'high' ? (config.escalationModel ?? 'deepseek-v4.1-flash') : config.model);
                // Parada visível: orçamento pós-selo esgotado sem READY é
                // abandono registrado, nunca cauda infinita nem verde falso.
                if (observeAegisState(workspace.dir).envelope?.state !== 'READY_TO_COMMIT') postSealBudgetStop = true;
              }
            }
            if (Array.isArray(phase2.turnLog)) turnLog.push(...phase2.turnLog);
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
            noteProviderError(phase2);
            phaseBreakdown.post_seal_usd = roundUsd(phase2.usd);
            phaseBreakdown.post_seal_turns = phase2.llmTurns;
            phaseBreakdown.post_seal_wall_ms = phase2.wallMs;
            postSealEscalationInjected = postSealEscalationInjected || Boolean(phase2.escalationInjected);
            // Guarantee loop: close candidato só é aceito se gate executável
            // morde E reviewer independente aprova. Reject/uncertain/gate
            // fraco => reparo escalado e re-review; persistindo, abandono
            // visível (close=false), nunca verde falso silencioso.
            if (config.guaranteeStack && !abortReason) {
              const attempts = [];
              const maxGuaranteeAttempts = 3;
              for (let attempt = 0; attempt < maxGuaranteeAttempts; attempt += 1) {
                const obsNow = observeAegisState(workspace.dir);
                if (obsNow.envelope?.state !== 'READY_TO_COMMIT') break;
                const contractNow = readSealedContract(workspace.dir);
                const gate = runSystemScenarioGate(workspace.dir, contractNow);
                const uncertaintySignals = [
                  ...(gate.uncertainty ? ['scenario_gate_weak'] : []),
                  ...(Object.keys(gateErrorsByCode).length ? ['gate_errors'] : []),
                  ...(phaseBreakdown.post_seal_turns > 8 ? ['post_seal_tail'] : []),
                  ...(guaranteeTier === 'high' ? ['high_tier'] : []),
                ];
                const reviewModel = config.reviewerModel ?? config.model;
                const remWallR = Math.max(0, config.maxWallMs - totalWallMs);
                const remUsdR = typeof remainingUsd === 'number' ? roundUsd(remainingUsd - totalUsd) : Number.POSITIVE_INFINITY;
                const reviewPhase = await executePhase('independent_review',
                    buildIndependentReviewPrompt({ task, contract: contractNow, diff: collectReviewDiff(workspace.dir), gate }),
                    null, remWallR, remUsdR,
                    { model: reviewModel, maxTurns: 1, maxTokens: 4096, noTools: true, systemPrompt: 'Independent code reviewer. Answer only the requested JSON. No tools.' });
                if (Array.isArray(reviewPhase.turnLog)) turnLog.push(...reviewPhase.turnLog);
                addTokenUsage(tokens, reviewPhase.tokens); mergeCounts(gateErrorsByCode, reviewPhase.gateErrorsByCode);
                totalUsd = roundUsd(totalUsd + reviewPhase.usd); totalTurns += reviewPhase.llmTurns;
                totalToolCalls += reviewPhase.toolCalls; totalWallMs += reviewPhase.wallMs;
                phaseBreakdown.post_seal_usd = roundUsd(phaseBreakdown.post_seal_usd + reviewPhase.usd);
                phaseBreakdown.post_seal_turns += reviewPhase.llmTurns;
                phaseBreakdown.post_seal_wall_ms += reviewPhase.wallMs;
                noteProviderError(reviewPhase);
                let review = parseReviewVerdict(reviewPhase.assistantText);
                let adjudicationModel = null;
                let probeResult = runReviewerProbe(workspace.dir, review.probe);
                let systemProbeResult = null;
                if (config.systemProbeLean && typeof task.systemProbe === 'string') {
                  systemProbeResult = { ...runReviewerProbe(workspace.dir, task.systemProbe), source: 'system_boundary' };
                }
                const concreteFailure = (!gate.ok) || (probeResult.ran && !probeResult.ok_current) || (systemProbeResult?.ran && !systemProbeResult.ok_current);
                const probeInconclusive = !probeResult.ran || !probeResult.bites_base || (probeResult.current_counts?.total ?? 0) < 3 || (systemProbeResult ? (!systemProbeResult.ran || !systemProbeResult.bites_base) : false);
                const needsAdjudication = !concreteFailure && (probeInconclusive || review.verdict === 'reject');
                if (needsAdjudication) {
                  adjudicationModel = config.reviewerModel ?? config.escalationModel ?? 'deepseek-v4.1-flash';
                  const adjPhase = await executePhase('independent_review_adjudication',
                    buildIndependentReviewPrompt({ task, contract: contractNow, diff: collectReviewDiff(workspace.dir), gate }),
                    null, Math.max(0, config.maxWallMs - totalWallMs),
                    typeof remainingUsd === 'number' ? roundUsd(remainingUsd - totalUsd) : Number.POSITIVE_INFINITY,
                    { model: adjudicationModel, maxTurns: 1, maxTokens: 16384, noTools: true, systemPrompt: 'Independent code reviewer. Answer only the requested JSON. No tools.' });
                  if (Array.isArray(adjPhase.turnLog)) turnLog.push(...adjPhase.turnLog);
                  addTokenUsage(tokens, adjPhase.tokens); mergeCounts(gateErrorsByCode, adjPhase.gateErrorsByCode);
                  totalUsd = roundUsd(totalUsd + adjPhase.usd); totalTurns += adjPhase.llmTurns;
                  totalToolCalls += adjPhase.toolCalls; totalWallMs += adjPhase.wallMs;
                  phaseBreakdown.post_seal_usd = roundUsd(phaseBreakdown.post_seal_usd + adjPhase.usd);
                  phaseBreakdown.post_seal_turns += adjPhase.llmTurns;
                  phaseBreakdown.post_seal_wall_ms += adjPhase.wallMs;
                  noteProviderError(adjPhase);
                  const adjReview = parseReviewVerdict(adjPhase.assistantText);
                  if (adjReview.verdict !== 'uncertain' || review.verdict === 'uncertain') review = adjReview;
                  if (adjPhase.abortReason && review.verdict === 'pass') review = { verdict: 'uncertain', findings: ['adjudicacao indisponivel: runner error'], confidence: null };
                  if (review.probe) probeResult = runReviewerProbe(workspace.dir, review.probe);
                  if (config.systemProbeLean && typeof task.systemProbe === 'string') systemProbeResult = { ...runReviewerProbe(workspace.dir, task.systemProbe), source: 'system_boundary' };
                }
                attempts.push({ attempt, gate, system_probe: systemProbeResult, review: { verdict: review.verdict, findings: review.findings, confidence: review.confidence, has_probe: Boolean(review.probe) }, probe: probeResult, review_model: reviewModel, adjudication_model: adjudicationModel, uncertainty_signals: uncertaintySignals });
                guaranteeDetail = { tier: guaranteeTier, attempts, accepted: false };
                if (reviewPhase.abortReason && review.verdict === 'pass') { guaranteeRejected = true; break; }
                const probeOk = probeResult.ran && probeResult.ok_current && (!systemProbeResult || (systemProbeResult.ran && systemProbeResult.ok_current && systemProbeResult.bites_base));
                const acceptedNow = guaranteeAccepted({ gateOk: gate.ok, probeOk, probeInconclusive, verdict: review.verdict });
                if (acceptedNow) { guaranteeDetail.accepted = true; break; }
                if (attempt === maxGuaranteeAttempts - 1) { guaranteeRejected = true; break; }
                const repairPrompt = [
                  'Gate de garantia/reviewer independente NÃO aprovou o close. Corrija somente os achados abaixo, sem sair do escopo selado, rode testes focais e chame close via aegis_act até READY_TO_COMMIT.',
                  `Gate executável slim: ${JSON.stringify({ ok: gate.ok, current_green: gate.current_green, red_on_base: gate.red_on_base, mutants_killed: gate.mutants_killed, ac_present: gate.ac_present, current_counts: gate.current_counts })}`,
                  `Reviewer (${review.verdict}): ${review.findings.join('; ') || 'sem achados textuais'}`,
                  (systemProbeResult?.concrete_failure || probeResult.concrete_failure) ? `Falha concreta de probe executável (fronteira AC do sistema/reviewer; corrija exatamente isto):\n${systemProbeResult?.concrete_failure ?? ''}\n${probeResult.concrete_failure ?? ''}` : 'Sem falha concreta de probe; corrija gate/findings acima.',
                  scaffold,
                ].filter(Boolean).join('\n\n');
                const remWallP = Math.max(0, config.maxWallMs - totalWallMs);
                const remUsdP = typeof remainingUsd === 'number' ? roundUsd(remainingUsd - totalUsd) : Number.POSITIVE_INFINITY;
                const repairPhase = await executePhase('post_seal_repair', repairPrompt, phase2.sessionId, remWallP, remUsdP,
                  { model: config.reviewerModel ? config.model : (guaranteeTier === 'high' ? (config.escalationModel ?? 'deepseek-v4.1-flash') : config.model), maxTurns: guaranteeTier === 'standard' ? 6 : 8 });
                if (Array.isArray(repairPhase.turnLog)) turnLog.push(...repairPhase.turnLog);
                addTokenUsage(tokens, repairPhase.tokens); mergeCounts(gateErrorsByCode, repairPhase.gateErrorsByCode);
                totalUsd = roundUsd(totalUsd + repairPhase.usd); totalTurns += repairPhase.llmTurns;
                totalToolCalls += repairPhase.toolCalls; totalInputFieldInvalid += repairPhase.inputFieldInvalid;
                totalWallMs += repairPhase.wallMs;
                phaseBreakdown.post_seal_usd = roundUsd(phaseBreakdown.post_seal_usd + repairPhase.usd);
                phaseBreakdown.post_seal_turns += repairPhase.llmTurns;
                phaseBreakdown.post_seal_wall_ms += repairPhase.wallMs;
                postSealEscalationInjected = true;
                noteProviderError(repairPhase);
                if (repairPhase.abortReason) { abortReason = repairPhase.abortReason; break; }
                phase2 = repairPhase;
              }
              if (guaranteeDetail && !guaranteeDetail.accepted && !abortReason) guaranteeRejected = true;
            }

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
    if (arm === 'current' && checkOnly) {
      const checkRes = Array.isArray(task.productTestCommand) && task.productTestCommand.length > 0
        ? runCommandWithCounts(task.productTestCommand, workspace.dir, agentEnv(workspace.dir))
        : { ok: false, passed: 0, failed: 0, total: 0 };
      closeOk = abortReason === null && checkRes.ok;
      closeDetail = { state: 'CHECK_ONLY', seal_performed: false, staged_count: 0,
        check_only: true, guarantee_tier: 'check', guarantee_stack: true,
        check: { ok: checkRes.ok, passed: checkRes.passed, failed: checkRes.failed, total: checkRes.total },
        seal_before_write: null, scope_ok: null, post_seal_budget_stop: false };
    } else if (arm === 'current') {
      const finalObs = observeAegisState(workspace.dir);
      const finalState = finalObs.envelope?.state ?? null;
      closeOk = finalState === 'READY_TO_COMMIT' && abortReason === null && !guaranteeRejected;
      closeDetail = {
        state: finalState,
        seal_performed: sealPerformed,
        staged_count: countStagedFiles(workspace.dir),
        review_nudge_performed: reviewNudgePerformed,
        review_nudge_skipped_reason: reviewNudgeSkippedReason,
        fresh_post_seal_session: Boolean(config.freshPostSealSession),
        system_contract_draft: Boolean(config.systemContractDraft),
        host_interrupt_pre_seal: Boolean(phase1.hostInterrupted),
        post_seal_escalation_injected: postSealEscalationInjected,
        post_seal_stack: Boolean(config.postSealStack),
        escalation_model: config.postSealStack ? (config.escalationModel ?? 'deepseek-v4.1-flash') : null,
        guarantee_stack: Boolean(config.guaranteeStack),
        system_probe_lean: Boolean(config.systemProbeLean),
        reviewer_model: config.reviewerModel ?? null,
        guarantee_tier: guaranteeTier,
        guarantee_rejected_visible: guaranteeRejected,
        check_only: false,
        post_seal_budget_stop: postSealBudgetStop,
        guarantee: guaranteeDetail,
        seal_before_write: sealPerformed && !turnLog.some((t) => (t.phase === 'pre_seal' || t.phase === 'pre_seal_nudge') && (t.actions ?? []).some((a) => a.tool === 'write_file')),
        ambiguous_visible_abandonment: !sealPerformed && finalState !== 'READY_TO_COMMIT',
        scope_ok: (() => { const c = readSealedContract(workspace.dir); const auth = new Set([...(c?.authorizedFiles ?? []), '.harness/config/project.json', '.gitignore', 'aegis']); return filesTouched.every((f) => auth.has(f) || f.startsWith('.harness/')); })(),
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
      allowance_usd: roundUsd(turnLog.reduce((s, t) => s + (t.allowance_usd ?? 0), 0)),
      list_cost_usd: roundUsd(turnLog.reduce((s, t) => s + (t.list_cost_usd ?? 0), 0)),
      cash_cost_usd: roundUsd(turnLog.reduce((s, t) => s + (t.cash_cost_usd ?? 0), 0)),
      billing_source: turnLog.find((t) => t.billing_source)?.billing_source ?? null,
      input_field_invalid: totalInputFieldInvalid,
      gate_errors_by_code: gateErrorsByCode,
      abort_reason: abortReason,
      provider_error: providerErrors.filter(Boolean).join('\n').slice(0, 2000) || null,
      phase_breakdown: phaseBreakdown,
      turn_log: turnLog,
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
    zenBridgePath: options.zenBridgePath ?? null,
    freshPostSealSession: Boolean(options.freshPostSealSession || options.guaranteeStack || options.systemProbeLean),
    systemContractDraft: Boolean(options.systemContractDraft || options.systemProbeLean),
    postSealStack: Boolean(options.postSealStack || options.guaranteeStack || options.systemProbeLean),
    guaranteeStack: Boolean(options.guaranteeStack || options.systemProbeLean),
    systemProbeLean: Boolean(options.systemProbeLean),
    escalationModel: options.escalationModel ?? 'deepseek-v4.1-flash',
    reviewerModel: options.reviewerModel ?? null,
  };
  validateRunConfig(config);

  const manifestDir = options.manifestDir ?? (options.manifestPath ? dirname(resolve(options.manifestPath)) : process.cwd());
  const manifest = options.manifest
    ? validateTaskManifest(options.manifest)
    : validateTaskManifest(JSON.parse(readFileSync(resolve(options.manifestPath), 'utf8')));
  const manifestHash = hashManifest(manifest);
  const onlyIds = config.only ? String(config.only).split(',').map((id) => id.trim()).filter(Boolean) : null;
  const selectedTasks = onlyIds
    ? manifest.tasks.filter((t) => onlyIds.includes(t.id))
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

  closeZenMcpClients();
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
    freshPostSealSession: false,
    systemContractDraft: false,
    postSealStack: false,
    guaranteeStack: false,
    systemProbeLean: false,
    escalationModel: 'deepseek-v4.1-flash',
    reviewerModel: null,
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
    if (flag === '--zen-bridge') { args.zenBridgePath = next; i += 1; continue; }
    if (flag === '--model') { args.model = next; i += 1; continue; }
    if (flag === '--agent') { args.agent = next; i += 1; continue; }
    if (flag === '--only') { args.only = next; i += 1; continue; }
    if (flag === '--live') { args.live = true; continue; }
    if (flag === '--approve-spend') { args.approveSpend = true; continue; }
    if (flag === '--dry-run') { args.dryRun = true; continue; }
    if (flag === '--fresh-post-seal-session') { args.freshPostSealSession = true; continue; }
    if (flag === '--system-contract-draft') { args.systemContractDraft = true; continue; }
    if (flag === '--post-seal-stack') { args.postSealStack = true; continue; }
    if (flag === '--guarantee-stack') { args.guaranteeStack = true; args.postSealStack = true; args.systemContractDraft = true; args.freshPostSealSession = true; continue; }
    if (flag === '--system-probe-lean') { args.systemProbeLean = true; args.guaranteeStack = true; args.postSealStack = true; args.systemContractDraft = true; args.freshPostSealSession = true; continue; }
    if (flag === '--escalation-model') { args.escalationModel = next; i += 1; continue; }
    if (flag === '--reviewer-model') { args.reviewerModel = next; i += 1; continue; }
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
