import { resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { parseVerifyContractArgs } from './cli_args.mjs';
import { aegisCommand } from './command_name.mjs';
import {
  buildContractSealFlow,
  buildVerifyContractOutcome,
  clearContractVerificationStamp,
  resolveGitHeadSha,
  validateContractContinuity,
  validateReviewStamp,
  verifyContract,
  writeContractVerificationStamp,
} from './contract_verifier.mjs';
import { emitGateFailure } from './gate_event.mjs';
import { defaultMaxSafeReadBytes, readSafeJson, writeFileAtomicSafe } from './safe_fs.mjs';
import { codingAgentEnvVars } from './subprocess_env.mjs';
import { buildActionEnvelope, deriveTrustState } from './trust_state.mjs';
import { normalizeRepoRelativePath } from './workspace_observer.mjs';

const POSITIVE_CONFIRMATIONS = new Set(['s', 'sim', 'y', 'yes']);
const SEAL_CONFIRMATION_PROMPT = 'Selar contrato? [s/N]: ';

/**
 * Detecta variável de ambiente de sessão de agente de codificação (ignora `'0'` e `'false'`).
 * @param {Record<string, string | undefined> | undefined} [env]
 * @returns {string | null}
 */
export function detectCodingAgentEnv(env = process.env) {
  return codingAgentEnvVars.find((name) => {
    const val = env?.[name];
    return typeof val === 'string' && val.trim().length > 0 && val.trim() !== '0' && val.trim().toLowerCase() !== 'false';
  }) ?? null;
}

/**
 * Interpreta a resposta da confirmação interativa de selagem humana (fail-closed).
 * @param {unknown} rawAnswer
 * @returns {boolean}
 */
export function parseHumanSealConfirmation(rawAnswer) {
  if (typeof rawAnswer !== 'string') return false;
  return POSITIVE_CONFIRMATIONS.has(rawAnswer.trim().toLowerCase());
}

/**
 * Avalia os pré-requisitos de identidade humana e terminal interativo (TTY) para selagem.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   stdinIsTTY?: boolean,
 *   stdoutIsTTY?: boolean,
 *   stderrIsTTY?: boolean,
 *   emitJson?: boolean,
 * }} [options]
 * @returns {{ ok: boolean, code: 'HUMAN_SEAL_REQUIRED' | 'HUMAN_SEAL_TTY_REQUIRED' | null, reason: string | null }}
 */
export function evaluateHumanSealTtyGate(options) {
  const opts = options ?? {};
  const agentEnv = detectCodingAgentEnv(opts.env ?? process.env);
  if (agentEnv) {
    return {
      ok: false,
      code: 'HUMAN_SEAL_REQUIRED',
      reason: `Aprovação humana obrigatória: sessão de agente detectada (${agentEnv}); a IA só pode validar rascunhos com ${buildContractSealFlow()}.`,
    };
  }
  const emitJson = Boolean(opts.emitJson);
  const stdinOk = Boolean(opts.stdinIsTTY);
  const outputOk = emitJson ? Boolean(opts.stderrIsTTY) : Boolean(opts.stdoutIsTTY);
  if (!stdinOk || !outputOk) {
    const outputLabel = emitJson ? 'stderr' : 'stdout';
    const missingStream = stdinOk ? outputLabel : 'stdin';
    return {
      ok: false,
      code: 'HUMAN_SEAL_TTY_REQUIRED',
      reason: `Selo humano exige terminal interativo (TTY ausente em ${missingStream}); execute ${aegisCommand} verify-contract diretamente no terminal.`,
    };
  }
  return { ok: true, code: null, reason: null };
}

function resolveSummaryDigest(contractSemanticDigest) {
  if (typeof contractSemanticDigest !== 'string' || contractSemanticDigest.length === 0) return 'indisponível';
  return contractSemanticDigest.slice(0, 12);
}

// Texto do resumo não pode forjar linhas/ANSI no terminal do selo humano.
function sanitizeSummaryText(value, maxLength) {
  let clean = '';
  for (const ch of String(value ?? '')) {
    const code = ch.codePointAt(0) ?? 0;
    clean += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? '?' : ch;
  }
  return clean.length > maxLength ? `${clean.slice(0, maxLength - 1)}…` : clean;
}

const summaryMaxPaths = 12;
const summaryMaxScenarios = 8;
const summaryMaxWarnings = 5;

function appendSummaryDemand(lines, demand) {
  if (typeof demand !== 'string' || demand.trim().length === 0) return;
  lines.push(`- Demanda: ${sanitizeSummaryText(demand.trim(), 240)}`);
}

function resolveSummaryScenarios(safe) {
  if (Array.isArray(safe.scenarios)) return safe.scenarios;
  if (Array.isArray(safe.contractData?.scenarios)) return safe.contractData.scenarios;
  return [];
}

function appendSummaryScenarios(lines, scenarios) {
  for (const sc of scenarios.slice(0, summaryMaxScenarios)) {
    const id = sanitizeSummaryText(sc?.id ?? 'AC-?', 24);
    const title = sanitizeSummaryText(sc?.title ?? '', 200);
    lines.push(`- ${id}: ${title}`);
  }
  if (scenarios.length > summaryMaxScenarios) {
    lines.push(`- Cenários: ... +${scenarios.length - summaryMaxScenarios} cenário(s)`);
  }
}

/**
 * Formata resumo determinístico do contrato antes do prompt de confirmação humana.
 * Caminhos, demanda, títulos de cenários e avisos sanitizados (sem controle/ANSI/newline) e com teto de itens/tamanho.
 * @param {{
 *   demand?: string | null,
 *   scenarios?: Array<{ id?: string, title?: string }>,
 *   contractData?: { scenarios?: Array<{ id?: string, title?: string }> } | null,
 *   contractSemanticDigest?: string | null,
 *   authorizedPaths?: string[],
 *   scenarioCount?: number,
 *   risk?: string | null,
 *   tier?: string | null,
 *   warnings?: string[],
 * } | null | undefined} result
 * @returns {string}
 */
export function formatHumanSealSummary(result) {
  const safe = result ?? {};
  const digest = resolveSummaryDigest(safe.contractSemanticDigest);
  const files = Array.isArray(safe.authorizedPaths) ? safe.authorizedPaths : [];
  const warnings = Array.isArray(safe.warnings) ? safe.warnings : [];
  const riskLabel = safe.risk === 'high' ? 'alto' : 'normal';
  const scenarios = typeof safe.scenarioCount === 'number' && Number.isInteger(safe.scenarioCount) ? safe.scenarioCount : 0;
  const lines = [
    `[AEGIS][SEAL] Risco: ${riskLabel}${safe.tier === 'S' ? ' · Tier: S (cerimônia reduzida)' : ''} · Arquivos: ${files.length} · Cenários: ${scenarios} · Digest: ${digest}`,
  ];
  appendSummaryDemand(lines, safe.demand);
  if (files.length > 0) {
    const preview = files.slice(0, summaryMaxPaths).map((file) => sanitizeSummaryText(file, 120)).join(', ');
    const overflow = files.length > summaryMaxPaths ? ` (+${files.length - summaryMaxPaths})` : '';
    lines.push(`- Autorizados: ${preview}${overflow}`);
  }
  appendSummaryScenarios(lines, resolveSummaryScenarios(safe));
  for (const warning of warnings.slice(0, summaryMaxWarnings)) {
    lines.push(`- AVISO: ${sanitizeSummaryText(warning, 200)}`);
  }
  if (warnings.length > summaryMaxWarnings) {
    lines.push(`- AVISO: ... +${warnings.length - summaryMaxWarnings} aviso(s)`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Lê a confirmação do terminal; EOF (Ctrl-D/fecho do stdin) e SIGINT (Ctrl-C)
 * resolvem como cancelamento (`''`), nunca penduram nem matam o processo —
 * quem chama traduz para HUMAN_SEAL_CANCELLED com exit 1.
 * `signalSource` injetável (default `process`) para teste sem sinal real.
 * @param {{
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   prompt: string,
 *   signalSource?: { once: Function, removeListener?: Function } | null,
 * }} options
 * @returns {Promise<string>}
 */
export async function readTerminalConfirmation({
  input = process.stdin,
  output = process.stderr,
  prompt,
  signalSource = process,
}) {
  const rl = createInterface({ input, output, terminal: true });
  try {
    return await new Promise((resolveAnswer) => {
      let settled = false;
      const onSigint = () => settle('');
      const settle = (answer) => {
        if (settled) return;
        settled = true;
        signalSource?.removeListener?.('SIGINT', onSigint);
        resolveAnswer(answer);
      };
      signalSource?.once?.('SIGINT', onSigint);
      rl.once('close', () => settle(''));
      // Em TTY cru o Ctrl-C chega como evento do readline, não sinal do processo.
      rl.on('SIGINT', () => settle(''));
      rl.question(prompt).then((answer) => settle(answer)).catch(() => settle(''));
    });
  } finally {
    rl.close();
  }
}

function readBriefMetaSafe(paths) {
  const res = readSafeJson(paths.briefMetaPath, { repositoryRoot: paths.root, maxBytes: defaultMaxSafeReadBytes });
  return res.status === 'OK' ? res.value : null;
}

function resolveVerifyTargetPath(paths, rawPath) {
  if (!rawPath) return paths.contractMdPath;
  const relContract = normalizeRepoRelativePath(paths.root, rawPath);
  if (!relContract) throw new Error(`invalid_contract_path:${rawPath}`);
  return resolve(paths.root, relContract);
}

function isActiveContractTarget(paths, targetPath) {
  const jsonPath = paths.contractJsonPath ?? paths.contractMdPath.replace(/\.md$/u, '.json');
  return targetPath === paths.contractMdPath || targetPath === jsonPath;
}

async function writeRenderedContract({ paths, result, isActiveContract }) {
  if (!isActiveContract || typeof result.contractText !== 'string') return;
  await writeFileAtomicSafe(paths.contractMdPath, result.contractText, {
    repositoryRoot: paths.root,
    unsafeError: 'unsafe_contract_render_symlink',
  });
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

/**
 * Aplica a continuidade do contrato selado a um resultado de verificação (fail-closed).
 * @param {{ errors: string[], failureCode?: string | null, ok: boolean, preserveStamp?: boolean }} result
 * @param {{ paths: { root: string, contractMdPath: string, contractVerifiedPath: string }, baseCommitSha?: string | null }} options
 */
export function applyContractContinuityCheck(result, { paths, baseCommitSha }) {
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

function buildCheapEnvelope(paths) {
  return buildActionEnvelope(deriveTrustState({ repositoryRoot: paths.root, paths, mode: 'guard' }));
}

function emitJsonLine(writeStdout, payload) {
  writeStdout(`${JSON.stringify(payload, null, 2)}\n`);
}

function emitSealGateFailure({ paths, dryRun, emitJson, code, reason, result, writeStdout, writeStderr }) {
  const outcome = buildVerifyContractOutcome({
    dryRun,
    code,
    result: {
      ok: false,
      errors: [reason],
      warnings: [],
      authorizedPaths: [],
      scenarioCount: 0,
      risk: result?.risk ?? null,
      workspaceFreshness: result?.workspaceFreshness ?? null,
    },
  });
  if (emitJson) {
    emitJsonLine(writeStdout, { ...outcome, ...buildCheapEnvelope(paths) });
  } else {
    writeStderr(`[AEGIS][CONTRACT] FAIL (1 erro(s))\n- ${outcome.errors[0]}\n  Ação [${outcome.code}]: ${outcome.fixHint}\n`);
  }
  emitGateFailure(writeStderr, {
    command: 'verify-contract',
    gate: 'contract',
    code: outcome.code,
    fixHint: outcome.fixHint,
  });
  return 1;
}

function emitVerifyValidationFailure({ paths, result, dryRun, isActiveContract, emitJson, writeStdout, writeStderr }) {
  if (!dryRun && isActiveContract && !result.preserveStamp) {
    clearContractVerificationStamp(paths.contractVerifiedPath, { repositoryRoot: paths.root });
  }
  const outcome = buildVerifyContractOutcome({ result, dryRun });
  if (emitJson) {
    emitJsonLine(writeStdout, { ...outcome, ...buildCheapEnvelope(paths) });
  } else {
    const lines = [
      `[AEGIS][CONTRACT] FAIL${dryRun ? ' [DRY-RUN]' : ''} (${outcome.errors.length} erro(s))`,
      ...outcome.errors.map((e) => `- ${e}`),
      ...outcome.warnings.map((w) => `- AVISO: ${w}`),
    ];
    if (outcome.fixHint) lines.push(`  Ação [${outcome.code}]: ${outcome.fixHint}`);
    writeStderr(`${lines.join('\n')}\n`);
  }
  emitGateFailure(writeStderr, {
    command: 'verify-contract',
    gate: 'contract',
    code: outcome.code,
    fixHint: outcome.fixHint,
  });
  return 1;
}

async function promptForHumanConfirmation({
  result, emitJson, readConfirmation, confirmationInput, confirmationOutput, signalSource, writeStdout, writeStderr,
}) {
  const writePrompt = emitJson ? writeStderr : writeStdout;
  writePrompt(formatHumanSealSummary(result));
  try {
    if (readConfirmation) {
      return await readConfirmation(SEAL_CONFIRMATION_PROMPT);
    }
    return await readTerminalConfirmation({
      input: confirmationInput ?? process.stdin,
      output: confirmationOutput ?? (emitJson ? process.stderr : process.stdout),
      prompt: SEAL_CONFIRMATION_PROMPT,
      signalSource: signalSource ?? process,
    });
  } catch {
    return '';
  }
}

async function runInteractiveSealGate({
  paths,
  result,
  dryRun,
  emitJson,
  env,
  stdinIsTTY,
  stdoutIsTTY,
  stderrIsTTY,
  readConfirmation,
  confirmationInput,
  confirmationOutput,
  signalSource,
  writeStdout,
  writeStderr,
}) {
  const ttyGate = evaluateHumanSealTtyGate({ env, stdinIsTTY, stdoutIsTTY, stderrIsTTY, emitJson });
  if (!ttyGate.ok && ttyGate.code && ttyGate.reason) {
    return emitSealGateFailure({
      paths, dryRun, emitJson, code: ttyGate.code, reason: ttyGate.reason, result, writeStdout, writeStderr,
    });
  }
  const rawAnswer = await promptForHumanConfirmation({
    result, emitJson, readConfirmation, confirmationInput, confirmationOutput, signalSource, writeStdout, writeStderr,
  });
  if (!parseHumanSealConfirmation(rawAnswer)) {
    return emitSealGateFailure({
      paths,
      dryRun,
      emitJson,
      code: 'HUMAN_SEAL_CANCELLED',
      reason: 'Selo humano cancelado pelo usuário (confirmação positiva [s/N] não recebida); nenhum selo foi gravado.',
      result,
      writeStdout,
      writeStderr,
    });
  }
  return 0;
}

function resolveVerifyIo(options) {
  return {
    env: options.env ?? process.env,
    stdinIsTTY: options.stdinIsTTY ?? Boolean(process.stdin.isTTY),
    stdoutIsTTY: options.stdoutIsTTY ?? Boolean(process.stdout.isTTY),
    stderrIsTTY: options.stderrIsTTY ?? Boolean(process.stderr.isTTY),
    readConfirmation: options.readConfirmation ?? null,
    confirmationInput: options.confirmationInput ?? null,
    confirmationOutput: options.confirmationOutput ?? null,
    signalSource: options.signalSource ?? null,
    writeStdout: options.writeStdout ?? ((chunk) => { process.stdout.write(chunk); }),
    writeStderr: options.writeStderr ?? ((chunk) => { process.stderr.write(chunk); }),
  };
}

function runContractValidation(paths, targetPath, { dryRun, isActiveContract }) {
  const meta = readBriefMetaSafe(paths);
  const result = verifyContract({
    repositoryRoot: paths.root,
    contractPath: targetPath,
    expectedSnapshotDigest: meta?.sourceSnapshotDigest ?? null,
  });
  const currentHead = resolveGitHeadSha(paths.root);
  const baseCommitSha = meta?.baseCommitSha ?? currentHead;
  applyHeadMismatchCheck(result, { dryRun, isActiveContract, meta, currentHead });
  if (isActiveContract) applyContractContinuityCheck(result, { paths, baseCommitSha });
  applyReviewGateCheck(result, { dryRun, isActiveContract, paths });
  const demand = typeof meta?.intent === 'string' && meta.intent.trim().length > 0 ? meta.intent.trim() : null;
  return { result, baseCommitSha, demand };
}

/**
 * Orquestra `verify-contract` com portões na ordem:
 * (1) bloqueio de sessão de agente (`HUMAN_SEAL_REQUIRED`),
 * (2) validação estrutural, HEAD, continuidade e S4.1,
 * (3) terminal interativo TTY (`HUMAN_SEAL_TTY_REQUIRED`),
 * (4) confirmação explícita `[s/N]` (`HUMAN_SEAL_CANCELLED`).
 * @param {{
 *   paths: ReturnType<import('./workspace_observer.mjs').resolveRuntimePaths>,
 *   args: string[],
 *   env?: Record<string, string | undefined>,
 *   stdinIsTTY?: boolean,
 *   stdoutIsTTY?: boolean,
 *   stderrIsTTY?: boolean,
 *   readConfirmation?: ((prompt: string) => Promise<string> | string) | null,
 *   confirmationInput?: NodeJS.ReadableStream | null,
 *   confirmationOutput?: NodeJS.WritableStream | null,
 *   signalSource?: { once: Function, removeListener?: Function } | null,
 *   writeStdout?: (chunk: string) => void,
 *   writeStderr?: (chunk: string) => void,
 * }} options
 * @returns {Promise<number>}
 */
export async function executeVerifyContract(options) {
  const { paths, args } = options;
  const io = resolveVerifyIo(options);
  const { dryRun, emitJson, rawPath } = parseVerifyContractArgs(args);
  const targetPath = resolveVerifyTargetPath(paths, rawPath);
  const isActiveContract = isActiveContractTarget(paths, targetPath);
  const requiresHumanSeal = !dryRun && isActiveContract;

  const agentEnv = requiresHumanSeal ? detectCodingAgentEnv(io.env) : null;
  if (agentEnv) {
    return emitSealGateFailure({
      paths,
      dryRun,
      emitJson,
      code: 'HUMAN_SEAL_REQUIRED',
      reason: `Aprovação humana obrigatória: sessão de agente detectada (${agentEnv}); a IA só pode validar rascunhos com ${buildContractSealFlow()}.`,
      result: null,
      writeStdout: io.writeStdout,
      writeStderr: io.writeStderr,
    });
  }

  const { result, baseCommitSha, demand } = runContractValidation(paths, targetPath, { dryRun, isActiveContract });
  if (!result.ok) {
    return emitVerifyValidationFailure({
      paths, result, dryRun, isActiveContract, emitJson, writeStdout: io.writeStdout, writeStderr: io.writeStderr,
    });
  }

  await writeRenderedContract({ paths, result, isActiveContract });

  if (requiresHumanSeal) {
    const sealCode = await runInteractiveSealGate({
      paths, result: { ...result, demand }, dryRun, emitJson, ...io,
    });
    if (sealCode !== 0) return sealCode;
    await writeContractVerificationStamp({
      stampPath: paths.contractVerifiedPath,
      contractData: result.contractData,
      sourceRoots: result.sourceRoots ?? [],
      authorizedPaths: result.authorizedPaths,
      baseCommitSha,
      repositoryRoot: paths.root,
      risk: result.risk,
    });
  }

  if (emitJson) {
    emitJsonLine(io.writeStdout, { ...buildVerifyContractOutcome({ result, dryRun }), ...buildCheapEnvelope(paths) });
  } else {
    io.writeStdout(formatVerifyPassOutput(result, dryRun));
  }
  return 0;
}
