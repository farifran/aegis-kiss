import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { parseApplyArgs, parseHandoffArgs, parseJsonOnlyArgs } from './cli_args.mjs';
import { aegisCommand } from './command_name.mjs';
import { buildCompactDecisionTemplate, parseContractJson, renderContractMarkdown } from './contract_json.mjs';
import { buildVerifyContractOutcome, computeContractSemanticDigest, extractContractSemantics, verifyContractMarkdown, writeReviewStamp } from './contract_verifier.mjs';
import { emitGateFailure } from './gate_event.mjs';
import { canonicalDigest } from './canonical_json.mjs';
import { CONTRACT_SEMANTICS_SCHEMA } from './protocol_manifest.mjs';
import { defaultMaxSafeReadBytes, readSafeUtf8Text, removeSafePath } from './safe_fs.mjs';
import { deriveTrustState } from './trust_state.mjs';
import { normalizeRepoRelativePath, writeFileAtomic } from './workspace_observer.mjs';

export const NEXT_SCHEMA = 'aegis.next.v1';
const CONTRACT_INPUT_KINDS = new Set(['write_contract', 'fix_contract']);

/**
 * Projeta o ator esperado a partir do estado/nextAction já derivados pelo trust_state.
 * @param {{ state?: string | null, nextAction?: { kind?: string | null } | null }} snapshot
 * @returns {'model_input' | 'human_seal' | 'done'}
 */
export function resolveNextActor(snapshot) {
  const state = snapshot?.state;
  const kind = snapshot?.nextAction?.kind;
  if (state === 'SEAL_REQUIRED' && kind === 'human_seal') return 'human_seal';
  if (state === 'READY_TO_COMMIT' && kind === 'complete') return 'done';
  return 'model_input';
}

function normalizeNextAction(action) {
  if (!action) return null;
  return {
    kind: action.kind ?? null,
    command: action.command ?? null,
    reason: action.reason ?? null,
  };
}

function expectedNextInput(actor, action) {
  if (actor !== 'model_input' || !CONTRACT_INPUT_KINDS.has(action?.kind)) return null;
  return { schema: CONTRACT_SEMANTICS_SCHEMA, format: 'compact', path: '.harness/runtime/decision.json' };
}

function buildDecisionSchemaGuide() {
  return {
    template: buildCompactDecisionTemplate(),
    rules: [
      'Forma compacta: schema omitido; outOfScope/decisions omitidos quando vazios; risk omitido em normal, "high" só em risco alto.',
      'authorizedFiles: strings; sufixo ":novo" marca arquivo novo. Objetos {path,isNew} legados também são aceitos.',
      'scenarios: ao menos 2 arrays [title,given,when,then]; IDs AC-1..N são gerados. Objetos legados também são aceitos.',
      'Campos desconhecidos ou derivados são rejeitados; strings de uma linha; decisions não pode conter linha de risco.',
      'apply valida (dry-run absorvido), grava canônico e, em risco normal, registra a auto-revisão S4.1; risco alto exige reviewer independente.',
    ],
  };
}

function normalizeNextError(error) {
  const normalized = {
    code: typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'UNKNOWN',
    fixHint: typeof error?.fixHint === 'string' && error.fixHint.length > 0 ? error.fixHint : null,
  };
  if (typeof error?.field === 'string' && error.field.length > 0) normalized.field = error.field;
  return normalized;
}

/**
 * @param {{
 *   snapshot: { state?: string | null, nextAction?: { kind?: string | null, command?: string | null, reason?: string | null } | null, allowedWrites?: string[] | null },
 *   errors?: Array<{ code?: string | null, fixHint?: string | null, field?: string | null }>,
 * }} options
 */
export function buildNextResponse({ snapshot, errors = [] }) {
  const actor = resolveNextActor(snapshot);
  const action = normalizeNextAction(snapshot?.nextAction ?? null);
  const expected = expectedNextInput(actor, action);
  return {
    schema: NEXT_SCHEMA,
    state: snapshot?.state ?? null,
    actor,
    next: action,
    expected,
    decisionSchema: expected ? buildDecisionSchemaGuide() : null,
    errors: errors.map(normalizeNextError),
    allowedWrites: Array.isArray(snapshot?.allowedWrites) ? [...snapshot.allowedWrites] : [],
  };
}

/** @param {ReturnType<typeof buildNextResponse>} payload */
export function formatNextText(payload) {
  const action = payload.next?.kind ?? 'none';
  const lines = [
    `[AEGIS][NEXT] actor=${payload.actor} state=${payload.state} action=${action}${payload.next?.command ? ` command=${payload.next.command}` : ''}`,
  ];
  if (payload.next?.reason) lines.push(`- ${payload.next.reason}`);
  if (payload.expected) lines.push(`- Esperado: ${payload.expected.schema} em ${payload.expected.path}`);
  for (const error of payload.errors) {
    const field = error.field ? ` (${error.field})` : '';
    lines.push(`- [${error.code}]${field} ${error.fixHint ?? 'sem fixHint'}`);
  }
  return `${lines.join('\n')}\n`;
}

function resolveDecisionTarget(paths, rawPath) {
  if (!rawPath) return { abs: resolve(paths.runtimeDir, 'decision.json'), rel: '.harness/runtime/decision.json' };
  const rel = normalizeRepoRelativePath(paths.root, rawPath);
  if (!rel) throw new Error(`invalid_decision_path:${rawPath}`);
  return { abs: resolve(paths.root, rel), rel };
}

/**
 * @param {{
 *   code: string,
 *   fixHint: string | null,
 *   errors: string[],
 *   diagnostics?: any[],
 *   decisionRel: string,
 *   warnings?: any[],
 *   authorizedPaths?: string[],
 *   scenarioCount?: number,
 *   risk?: string | null,
 *   declaredRisk?: string | null,
 *   inferredRisk?: string | null,
 *   riskSignals?: any[],
 *   digest?: string | null,
 * }} options
 */
function applyFailureOutcome({ code, fixHint, errors, diagnostics = [], decisionRel, warnings = [], authorizedPaths = [], scenarioCount = 0, risk = null, declaredRisk = null, inferredRisk = null, riskSignals = [], digest = null }) {
  return {
    schema: 'aegis.apply.v1',
    ok: false,
    code,
    fixHint,
    errors,
    diagnostics,
    warnings,
    authorizedPaths,
    scenarioCount,
    risk,
    declaredRisk,
    inferredRisk,
    riskSignals,
    contractSemanticDigest: digest,
    decisionPath: decisionRel,
  };
}

function applyOutcomeFromResult(result, decisionRel) {
  const base = buildVerifyContractOutcome({ result, dryRun: true });
  return applyFailureOutcome({
    code: base.code === 'CONTRACT_DRY_RUN_PASS' ? 'CONTRACT_INVALID' : base.code,
    fixHint: base.fixHint,
    errors: base.errors,
    diagnostics: base.diagnostics,
    warnings: base.warnings,
    authorizedPaths: base.authorizedPaths,
    scenarioCount: base.scenarioCount,
    risk: base.risk,
    declaredRisk: base.declaredRisk,
    inferredRisk: base.inferredRisk,
    riskSignals: base.riskSignals,
    digest: base.contractSemanticDigest ?? null,
    decisionRel,
  });
}

function applyReadFailureOutcome(decisionRel, status) {
  const code = status === 'MISSING' ? 'CONTRACT_MISSING' : 'CONTRACT_UNSAFE';
  const fixHint = code === 'CONTRACT_MISSING'
    ? `Crie ${decisionRel} com o Decision JSON (schema aegis.contract_semantics.v1) e rode ${aegisCommand} apply.`
    : 'Substitua o Decision JSON por um arquivo regular válido dentro do repositório.';
  return applyFailureOutcome({ code, fixHint, errors: [fixHint], decisionRel });
}

function emitApplyOutcome(outcome, emitJson) {
  if (!outcome.ok) {
    emitGateFailure((chunk) => process.stderr.write(chunk), {
      command: 'apply',
      gate: 'contract',
      code: outcome.code,
      fixHint: outcome.fixHint,
    });
  }
  if (emitJson) {
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
    if (!outcome.ok) process.exitCode = 1;
    return;
  }
  if (outcome.ok) {
    const next = outcome.next === 'independent_review' ? 'revisão independente' : 'selo humano';
    process.stdout.write(`[AEGIS][APPLY] PASS risco=${outcome.risk} cenários=${outcome.scenarioCount} próximo=${next}\n`);
    return;
  }
  const lines = [
    `[AEGIS][APPLY] FAIL (${outcome.errors.length} erro(s))`,
    ...outcome.errors.map((error) => `- ${error}`),
  ];
  if (outcome.fixHint) lines.push(`  Ação [${outcome.code}]: ${outcome.fixHint}`);
  process.stderr.write(`${lines.join('\n')}\n`);
  process.exitCode = 1;
}

function applyParseFailureOutcome(diagnostics, decisionRel) {
  const first = diagnostics[0] ?? {};
  return applyFailureOutcome({
    code: typeof first.code === 'string' ? first.code : 'CONTRACT_INVALID',
    fixHint: typeof first.action === 'string' ? first.action : null,
    errors: diagnostics.map((diagnostic) => diagnostic.message),
    diagnostics,
    decisionRel,
  });
}

function buildAppliedSuccessOutcome(result, decisionRel, { reviewRecorded = false, decisionConsumed = false } = {}) {
  return {
    schema: 'aegis.apply.v1',
    ok: true,
    code: 'CONTRACT_APPLIED',
    fixHint: null,
    errors: [],
    diagnostics: [],
    warnings: result.warnings,
    authorizedPaths: result.authorizedPaths,
    scenarioCount: result.scenarioCount,
    risk: result.risk,
    declaredRisk: result.declaredRisk,
    inferredRisk: result.inferredRisk,
    riskSignals: result.riskSignals,
    contractSemanticDigest: result.contractSemanticDigest,
    contractJsonPath: '.harness/runtime/contract.json',
    contractMarkdownPath: '.harness/runtime/contract.md',
    decisionPath: decisionRel,
    dryRunAbsorbed: true,
    reviewRecorded,
    decisionConsumed,
    next: result.risk === 'high' ? 'independent_review' : 'human_seal',
  };
}

async function writeAppliedContract(paths, data, result) {
  await writeFileAtomic(paths.contractJsonPath, `${JSON.stringify(data, null, 2)}\n`, { repositoryRoot: paths.root });
  await writeFileAtomic(paths.contractMdPath, result.contractText ?? '', { repositoryRoot: paths.root });
}

export async function executeApplyCommand(paths, args, { emit = true } = {}) {
  const finish = (outcome) => { if (emit) emitApplyOutcome(outcome, emitJson); return outcome; };
  const { emitJson, rawPath } = parseApplyArgs(args);
  const decision = resolveDecisionTarget(paths, rawPath);
  const read = readSafeUtf8Text(decision.abs, { repositoryRoot: paths.root, maxBytes: defaultMaxSafeReadBytes });
  if (read.status !== 'OK' || typeof read.text !== 'string') {
    return finish(applyReadFailureOutcome(decision.rel, read.status));
  }
  const result = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: decision.abs });
  if (!result.ok) {
    return finish(applyOutcomeFromResult(result, decision.rel));
  }
  const parsed = parseContractJson(read.text);
  if (!parsed.ok) {
    return finish(applyParseFailureOutcome(parsed.diagnostics, decision.rel));
  }
  await writeAppliedContract(paths, parsed.data, result);
  const canonical = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: paths.contractMdPath });
  if (!canonical.ok || canonical.contractSemanticDigest !== result.contractSemanticDigest) {
    return finish(applyOutcomeFromResult(canonical, decision.rel));
  }
  let reviewRecorded = false;
  if (canonical.risk === 'normal') {
    await writeReviewStamp({
      stampPath: paths.reviewStampPath,
      contractText: canonical.contractText ?? '',
      verdict: 'PASS',
      repositoryRoot: paths.root,
    });
    reviewRecorded = true;
  }
  let decisionConsumed = false;
  if (decision.rel === '.harness/runtime/decision.json') {
    decisionConsumed = removeSafePath(decision.abs, { repositoryRoot: paths.root, throwOnUnsafe: false }).removed === true;
  }
  return finish(buildAppliedSuccessOutcome(canonical, decision.rel, { reviewRecorded, decisionConsumed }));
}

function emitMigrateOutcome(outcome, emitJson) {
  if (!outcome.ok) {
    emitGateFailure((chunk) => process.stderr.write(chunk), {
      command: 'migrate-contract', gate: 'contract', code: outcome.code, fixHint: outcome.fixHint,
    });
  }
  if (emitJson) {
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
    if (!outcome.ok) process.exitCode = 1;
    return;
  }
  if (outcome.ok) {
    process.stdout.write(`[AEGIS][MIGRATE] PASS ${outcome.migrated ? 'contract.md legado migrado para contract.json' : 'contract.json já é a fonte'} digest=${String(outcome.contractSemanticDigest ?? '').slice(0, 12)}\n`);
    return;
  }
  process.stderr.write(`[AEGIS][MIGRATE] FAIL — ${outcome.errors[0] ?? outcome.code}\n`);
  process.exitCode = 1;
}

function migrateFailureOutcome(code, errors, fixHint) {
  return {
    schema: 'aegis.migrate_contract.v1', ok: false, code, migrated: false,
    contractJsonPath: '.harness/runtime/contract.json',
    contractMarkdownPath: '.harness/runtime/contract.md',
    contractSemanticDigest: null, errors, fixHint,
  };
}

function migrateSuccessOutcome(code, migrated, digest) {
  return {
    schema: 'aegis.migrate_contract.v1', ok: true, code, migrated,
    contractJsonPath: '.harness/runtime/contract.json',
    contractMarkdownPath: '.harness/runtime/contract.md',
    contractSemanticDigest: digest, errors: [], fixHint: null,
  };
}

async function migrateAlreadyJson(paths) {
  const current = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: paths.contractMdPath });
  if (!current.ok || current.contractSource !== 'json') {
    return migrateFailureOutcome(current.failureCode ?? 'CONTRACT_INVALID', current.errors,
      `Corrija .harness/runtime/contract.json (fonte padrão) ou rode ${aegisCommand} apply com um decision.json válido.`);
  }
  await writeFileAtomic(paths.contractMdPath, current.contractText ?? '', { repositoryRoot: paths.root });
  return migrateSuccessOutcome('CONTRACT_ALREADY_JSON', false, current.contractSemanticDigest);
}

async function migrateLegacyMarkdown(paths) {
  const legacy = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: paths.contractMdPath });
  if (!legacy.ok || legacy.contractSource !== 'markdown') {
    return migrateFailureOutcome(legacy.failureCode ?? 'CONTRACT_INVALID', legacy.errors,
      `Sem contract.md legado válido para migrar; escreva .harness/runtime/decision.json compacto e rode ${aegisCommand} apply.`);
  }
  const parsed = parseContractJson(JSON.stringify(extractContractSemantics(legacy.contractText ?? '')));
  if (!parsed.ok) {
    return migrateFailureOutcome('CONTRACT_INVALID', parsed.diagnostics.map((d) => d.message),
      'A projeção semântica do legado não coube no schema JSON; corrija o contract.md legado e tente de novo.');
  }
  const rendered = renderContractMarkdown(parsed.data).markdown;
  if (computeContractSemanticDigest(rendered) !== legacy.contractSemanticDigest) {
    return migrateFailureOutcome('CONTRACT_DIGEST_MISMATCH',
      ['Digest semântico divergiu na conversão legado -> JSON; nada foi gravado.'],
      'Reporte o caso: a conversão deve preservar o digest para não invalidar selos.');
  }
  await writeFileAtomic(paths.contractJsonPath, `${JSON.stringify(parsed.data, null, 2)}\n`, { repositoryRoot: paths.root });
  await writeFileAtomic(paths.contractMdPath, rendered, { repositoryRoot: paths.root });
  const canonical = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: paths.contractMdPath });
  if (!canonical.ok || canonical.contractSource !== 'json' || canonical.contractSemanticDigest !== legacy.contractSemanticDigest) {
    return migrateFailureOutcome(canonical.failureCode ?? 'CONTRACT_INVALID', canonical.errors,
      'Verificação pós-migração falhou; contract.json foi gravado, corrija-o como fonte padrão.');
  }
  return migrateSuccessOutcome('CONTRACT_MIGRATED', true, canonical.contractSemanticDigest);
}

/**
 * Migra um `contract.md` legado (sem `contract.json`) para o padrão JSON,
 * preservando o digest semântico — selos existentes continuam válidos.
 * Fail-closed: contrato legado inválido ou digest divergente não grava nada.
 */
export async function executeMigrateContractCommand(paths, args) {
  const { emitJson } = parseJsonOnlyArgs(args);
  const outcome = existsSync(paths.contractJsonPath)
    ? await migrateAlreadyJson(paths)
    : await migrateLegacyMarkdown(paths);
  emitMigrateOutcome(outcome, emitJson);
}

function resolveDiagnosticFixHint(diagnostic) {
  if (typeof diagnostic.action === 'string' && diagnostic.action.length > 0) return diagnostic.action;
  return typeof diagnostic.message === 'string' ? diagnostic.message : null;
}

function collectNextErrors(paths, snapshot) {
  if (!snapshot.contract?.present) return [];
  const result = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: paths.contractMdPath, skipFileLineChecks: true });
  if (result.ok) return [];
  return (result.diagnostics ?? []).map((diagnostic) => {
    const error = {
      code: typeof diagnostic.code === 'string' ? diagnostic.code : 'CONTRACT_INVALID',
      fixHint: resolveDiagnosticFixHint(diagnostic),
    };
    if (typeof diagnostic.evidence?.field === 'string' && diagnostic.evidence.field.length > 0) error.field = diagnostic.evidence.field;
    return error;
  });
}

export function executeNextCommand(paths, args) {
  const { emitJson } = parseJsonOnlyArgs(args);
  const snapshot = deriveTrustState({ repositoryRoot: paths.root, paths, mode: 'guard' });
  const payload = buildNextResponse({ snapshot, errors: collectNextErrors(paths, snapshot) });
  if (emitJson) process.stdout.write(`${JSON.stringify(payload)}\n`);
  else process.stdout.write(formatNextText(payload));
}


// --- Protocolo caixa-preta (Fase 1): observe/act sobre next/apply/close ---
// O modelo recebe estado + única ação legal + schema/template + erros com
// ponteiro de campo; nenhuma decisão depende de prosa, help ou código do Aegis.
export const PROTOCOL_SCHEMA = 'aegis.protocol.v2';

const PROTOCOL_ACTION_BY_KIND = new Map([
  ['generate_brief', 'start'],
  ['write_contract', 'submit_decision'],
  ['fix_contract', 'submit_decision'],
  ['record_review', 'attest_review'],
  ['human_seal', 'human_seal'],
  ['run_check', 'close'],
  ['verify_staged', 'close'],
  ['record_diff_review', 'attest_diff_review'],
  ['complete', null],
]);

const COMPACT_DECISION_INPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['scope', 'authorizedFiles', 'scenarios'],
  properties: {
    scope: { type: 'array', minItems: 1, items: { type: 'string' } },
    authorizedFiles: { type: 'array', minItems: 1, items: { type: 'string' } },
    outOfScope: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: { type: 'string' } },
    risk: { enum: ['normal', 'high'] },
    scenarios: {
      type: 'array', minItems: 2,
      items: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'string' } },
    },
  },
});

function protocolActor(state, actionId) {
  if (actionId === null) return 'done';
  if (actionId === 'human_seal') return 'human';
  if (actionId === 'attest_review' || actionId === 'attest_diff_review') return 'reviewer';
  return 'model';
}

/** @type {Array<[RegExp, string]>} */
const ERROR_CATEGORIES = [
  [/^STATE/u, 'STATE'], [/^(?:CONTRACT|INPUT)/u, 'INPUT'], [/REVIEW/u, 'REVIEW'],
  [/SEAL|STAMP/u, 'SEAL'], [/CHECK|^CLOSE|STAGED/u, 'CHECK'], [/LEGACY/u, 'LEGACY'],
  [/GUARD|SCOPE/u, 'SCOPE'], [/DOCTOR|ENV/u, 'ENV'],
];

function errorCategory(code) {
  return ERROR_CATEGORIES.find(([pattern]) => pattern.test(code))?.[1] ?? 'INTERNAL';
}

function normalizeProtocolError(error, actionId) {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'INTERNAL';
  const normalized = {
    code,
    category: errorCategory(code),
    retryable: errorCategory(code) !== 'INTERNAL',
    fix: { action: actionId },
  };
  const field = error?.field ?? error?.evidence?.field;
  if (typeof field === 'string' && field) {
    normalized.field = field;
    normalized.fix.field = field;
  }
  return normalized;
}

function buildProtocolAction(actionId, allowedWrites) {
  if (actionId === null) return null;
  const action = { id: actionId, allowedWrites };
  if (actionId === 'submit_decision') {
    action.inputSchema = COMPACT_DECISION_INPUT_SCHEMA;
    action.template = buildCompactDecisionTemplate();
  } else if (actionId === 'start') {
    action.inputSchema = {
      type: 'object', additionalProperties: false, required: ['demand'],
      properties: { demand: { type: 'string', minLength: 1 } },
    };
  }
  return action;
}

/**
 * Envelope caixa-preta: estado, ator, única ação legal e erros estruturados.
 * Sem command em string, sem rules em prosa, sem placeholder.
 */
export function buildProtocolEnvelope({ snapshot, errors = [] }) {
  const { state = null, nextAction = null, allowedWrites: writes = [], contract = {} } = snapshot ?? {};
  const actionId = PROTOCOL_ACTION_BY_KIND.get(nextAction?.kind) ?? null;
  const allowedWrites = Array.isArray(writes) ? [...writes] : [];
  const normalizedErrors = errors.map((error) => normalizeProtocolError(error, actionId));
  return {
    protocol: PROTOCOL_SCHEMA,
    revision: protocolRevision({ state, actionId, allowedWrites, contract, normalizedErrors }),
    state,
    actor: protocolActor(state, actionId),
    action: buildProtocolAction(actionId, allowedWrites),
    errors: normalizedErrors,
  };
}

function protocolRevision({ state, actionId, allowedWrites, contract, normalizedErrors }) {
  return canonicalDigest({
    state, actionId, allowedWrites,
    contractDigest: contract.semanticDigest ?? null,
    risk: contract.risk ?? null,
    authorizedPaths: contract.authorizedPaths ?? [],
    errors: normalizedErrors.map(({ code, field }) => ({ code, field: field ?? null })),
  });
}

function observeEnvelope(paths) {
  const snapshot = deriveTrustState({ repositoryRoot: paths.root, paths, mode: 'guard' });
  return buildProtocolEnvelope({ snapshot, errors: collectNextErrors(paths, snapshot) });
}

export function executeObserveCommand(paths, args) {
  parseJsonOnlyArgs(args);
  process.stdout.write(`${JSON.stringify(observeEnvelope(paths))}\n`);
}

/** @param {any} envelope @param {any} [result] */
function emitProtocol(envelope, result = null) {
  const payload = result ? { ...envelope, result } : envelope;
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  if (envelope.errors.length > 0) process.exitCode = 1;
  return payload;
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * act: executa só a ação legal do estado atual, com revisão esperada.
 * Fase 1 cobre submit_decision e close; demais ações são projetadas pelo
 * observe e entram no protocolo completo (Fase 2 do plano caixa-preta).
 * @param {any} paths
 * @param {string[]} args
 * @param {{ close?: () => Promise<any> }} [options]
 */
export async function executeActCommand(paths, args, { close } = {}) {
  parseJsonOnlyArgs(args);
  let request;
  try {
    request = await readStdinJson();
  } catch {
    return emitProtocol({
      ...observeEnvelope(paths),
      errors: [normalizeProtocolError({ code: 'INPUT_INVALID_JSON', field: '/' }, observeEnvelope(paths).action?.id ?? null)],
    });
  }
  const current = observeEnvelope(paths);
  const legalAction = current.action?.id ?? null;
  const gateError = actGateError(request, current, legalAction);
  if (gateError) return emitProtocol({ ...current, errors: [gateError] });
  if (legalAction === 'submit_decision') return actSubmitDecision(paths, current, request);
  if (legalAction === 'close' && typeof close === 'function') return actClose(paths, close);
  return emitProtocol({ ...current, errors: [normalizeProtocolError({ code: 'STATE_ACTION_UNSUPPORTED' }, legalAction)] });
}

function actGateError(request, current, legalAction) {
  if (request?.revision !== current.revision) return normalizeProtocolError({ code: 'STATE_STALE' }, legalAction);
  if (request?.action !== legalAction) return normalizeProtocolError({ code: 'STATE_ACTION_ILLEGAL' }, legalAction);
  return null;
}

async function actSubmitDecision(paths, current, request) {
  if (!request.payload || typeof request.payload !== 'object' || Array.isArray(request.payload)) {
    return emitProtocol({ ...current, errors: [normalizeProtocolError({ code: 'INPUT_PAYLOAD_REQUIRED', field: '/payload' }, 'submit_decision')] });
  }
  await writeFileAtomic(resolve(paths.runtimeDir, 'decision.json'), `${JSON.stringify(request.payload)}
`, { repositoryRoot: paths.root });
  const outcome = await executeApplyCommand(paths, ['--json'], { emit: false });
  const next = observeEnvelope(paths);
  if (!outcome.ok) {
    const diagnostics = outcome.diagnostics?.length ? outcome.diagnostics : [{ code: outcome.code }];
    return emitProtocol({ ...next, errors: diagnostics.map((d) => normalizeProtocolError(d, 'submit_decision')) });
  }
  return emitProtocol(next, { code: outcome.code, contractSemanticDigest: outcome.contractSemanticDigest, risk: outcome.risk });
}

async function actClose(paths, close) {
  const outcome = await close();
  const next = observeEnvelope(paths);
  if (!outcome.ok) {
    return emitProtocol({ ...next, errors: [normalizeProtocolError({ code: outcome.code ?? 'CHECK_FAILED' }, 'close')] });
  }
  return emitProtocol(next, { code: outcome.code, authorizedPaths: outcome.authorizedPaths });
}

export const HANDOFF_DEFAULT_THRESHOLD_BYTES = 120_000;
const HANDOFF_MAX_BYTES = 32_768;
const HANDOFF_FULL_FILE_MAX_BYTES = 16_384;

/** @param {{ contextBytes?: number | null, thresholdBytes?: number }} [options] */
export function decideHandoff({ contextBytes = null, thresholdBytes = HANDOFF_DEFAULT_THRESHOLD_BYTES } = {}) {
  if (contextBytes === null || !Number.isSafeInteger(contextBytes) || contextBytes <= thresholdBytes) return 'same_session';
  return 'handoff';
}

function signatureLines(text) {
  return text.split('\n')
    .filter((line) => /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var)\b/u.test(line))
    .slice(0, 80)
    .join('\n');
}

function fenced(text) {
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text.trimEnd()}\n${fence}`;
}


function handoffFileBody(repositoryRoot, relPath) {
  const read = readSafeUtf8Text(resolve(repositoryRoot, relPath), { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (read.status === 'MISSING') return '(arquivo novo ainda não criado)';
  if (read.status !== 'OK' || typeof read.text !== 'string') return `(conteúdo não incluído: ${read.status}; leia ${relPath} diretamente)`;
  if (Buffer.byteLength(read.text, 'utf8') <= HANDOFF_FULL_FILE_MAX_BYTES) return fenced(read.text);
  const signatures = signatureLines(read.text);
  return signatures ? `Arquivo grande; assinaturas:\n${fenced(signatures)}` : `(arquivo grande sem assinaturas extraídas; leia ${relPath} diretamente)`;
}

export function buildAdaptiveHandoff({ repositoryRoot, contractPath }) {
  const result = verifyContractMarkdown({ repositoryRoot, contractPath });
  if (!result.ok) return { ok: false, result, markdown: null, includedPaths: [], omittedPaths: [] };
  const sections = [
    '# Handoff adaptativo',
    '',
    `Contrato ativo: risco=${result.risk} digest=${String(result.contractSemanticDigest ?? '').slice(0, 12)}`,
    'Continue na nova sessão a partir deste contrato e dos arquivos autorizados abaixo; não releia o brief.',
    '',
    '## Contrato',
    '',
    (result.contractText ?? '').trim(),
    '',
    '## Arquivos autorizados',
  ];
  const includedPaths = [];
  const omittedPaths = [];
  let bytes = Buffer.byteLength(sections.join('\n'), 'utf8');
  for (const relPath of result.authorizedPaths ?? []) {
    const body = handoffFileBody(repositoryRoot, relPath);
    const section = `\n### ${relPath}\n\n${body}\n`;
    const sectionBytes = Buffer.byteLength(section, 'utf8');
    if (bytes + sectionBytes > HANDOFF_MAX_BYTES) {
      omittedPaths.push(relPath);
      continue;
    }
    sections.push(section);
    bytes += sectionBytes;
    includedPaths.push(relPath);
  }
  if (omittedPaths.length > 0) sections.push(`\nArquivos omitidos pelo teto do handoff: ${omittedPaths.join(', ')}`);
  sections.push('', `Fechamento: ${aegisCommand} close`, '');
  return { ok: true, result, markdown: sections.join('\n'), includedPaths, omittedPaths };
}

export async function executeHandoffCommand(paths, args) {
  const { emitJson, contextBytes, thresholdBytes } = parseHandoffArgs(args);
  const mode = decideHandoff({ contextBytes, thresholdBytes });
  if (mode === 'same_session') {
    const outcome = /** @type {any} */ ({ schema: 'aegis.handoff.v1', ok: true, mode, contextBytes, thresholdBytes, handoffPath: null });
    if (emitJson) process.stdout.write(`${JSON.stringify(outcome)}\n`);
    else process.stdout.write('[AEGIS][HANDOFF] mesma sessão (contexto abaixo do limiar; nenhum arquivo gerado)\n');
    return;
  }
  const built = buildAdaptiveHandoff({ repositoryRoot: paths.root, contractPath: paths.contractMdPath });
  if (!built.ok || !built.markdown) {
    const outcome = { schema: 'aegis.handoff.v1', ok: false, mode, code: built.result.failureCode ?? 'CONTRACT_INVALID', errors: built.result.errors ?? [] };
    if (emitJson) process.stdout.write(`${JSON.stringify(outcome)}\n`);
    else process.stderr.write(`[AEGIS][HANDOFF] FAIL — ${(outcome.errors[0] ?? outcome.code)}\n`);
    process.exitCode = 1;
    return;
  }
  const handoffPath = resolve(paths.runtimeDir, 'handoff.md');
  await writeFileAtomic(handoffPath, built.markdown, { repositoryRoot: paths.root });
  const outcome = /** @type {any} */ ({
    schema: 'aegis.handoff.v1', ok: true, mode, contextBytes, thresholdBytes,
    handoffPath: '.harness/runtime/handoff.md',
    bytes: Buffer.byteLength(built.markdown, 'utf8'),
    includedPaths: built.includedPaths,
    omittedPaths: built.omittedPaths,
  });
  if (emitJson) process.stdout.write(`${JSON.stringify(outcome)}\n`);
  else process.stdout.write(`[AEGIS][HANDOFF] PASS ${outcome.handoffPath} (${outcome.bytes} B)\n`);
}
