import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { resolve } from 'node:path';
import process from 'node:process';
import { parseApplyArgs, parseHandoffArgs, parseJsonOnlyArgs } from './cli_args.mjs';
import { aegisCommand } from './command_name.mjs';
import { buildDecisionTemplate, computeContractSemanticDigest, parseContractJson, toDecisionAuthoring } from './contract_json.mjs';
import { buildVerifyContractOutcome, verifyContract, writeReviewStamp } from './contract_verifier.mjs';
import { emitGateFailure } from './gate_event.mjs';
import { canonicalDigest, compareCodeUnits } from './canonical_json.mjs';
import { verifyStagedCheckPass } from './check_stamp.mjs';
import { CONTRACT_SEMANTICS_SCHEMA } from './protocol_manifest.mjs';
import { defaultMaxSafeReadBytes, readSafeFileBytes, readSafeUtf8Text, removeSafePath, writeFileAtomicSafe as writeFileAtomic, writeFilesOrderedSafeSync } from './safe_fs.mjs';
import { deriveTrustState } from './trust_state.mjs';
import { buildPrefilledDecision, resolvePrefilledPayload } from './prefilled_decision.mjs';
import { loadProjectConfig, normalizeRepoRelativePath } from './workspace_observer.mjs';

const NEXT_SCHEMA = 'aegis.next.v1';
const CONTRACT_INPUT_KINDS = new Set(['write_contract', 'fix_contract']);

/**
 * Projeta o ator esperado a partir do estado/nextAction já derivados pelo trust_state.
 * @param {{ state?: string | null, nextAction?: { kind?: string | null } | null }} snapshot
 * @returns {'model_input' | 'human_seal' | 'done'}
 */
function resolveNextActor(snapshot) {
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
  return { schema: CONTRACT_SEMANTICS_SCHEMA, path: '.harness/runtime/decision.json' };
}

// Sem prosa de regras (Fase 3): o template é a forma; erros de campo do
// validador (field + fix.action) ensinam o resto no ponto da falha.
function buildDecisionSchemaGuide() {
  return { template: buildDecisionTemplate() };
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
function formatNextText(payload) {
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
 *   tier?: string | null,
 *   risk?: string | null,
 *   declaredRisk?: string | null,
 *   inferredRisk?: string | null,
 *   riskSignals?: any[],
 *   digest?: string | null,
 * }} options
 */
function applyFailureOutcome({ code, fixHint, errors, diagnostics = [], decisionRel, warnings = [], authorizedPaths = [], scenarioCount = 0, tier = null, risk = null, declaredRisk = null, inferredRisk = null, riskSignals = [], digest = null }) {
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
    tier,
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
    tier: base.tier ?? null,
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
    tier: result.tier ?? null,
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

function readPreviousContractPair(paths) {
  const read = (target) => {
    const res = readSafeFileBytes(target, { repositoryRoot: paths.root, maxBytes: defaultMaxSafeReadBytes });
    if (res.status === 'MISSING') return null;
    if (res.status !== 'OK' || res.bytes === null) throw new Error(`unsafe_write_path:previous_contract_unreadable:${res.status.toLowerCase()}`);
    return res.bytes;
  };
  return { json: read(paths.contractJsonPath), md: read(paths.contractMdPath) };
}

/**
 * Swap ordenado do par contract.json+contract.md (render) com rollback:
 * falha de escrita ou de verificação pós-swap restaura o par anterior (ou
 * remove os criados). Retorna a verificação canônica pós-swap.
 */
function swapContractPair(paths, jsonContent, markdownContent, expectedDigest) {
  const previous = readPreviousContractPair(paths);
  writeFilesOrderedSafeSync([
    { path: paths.contractJsonPath, content: jsonContent },
    { path: paths.contractMdPath, content: markdownContent },
  ], { repositoryRoot: paths.root });
  const canonical = verifyContract({ repositoryRoot: paths.root, contractPath: paths.contractJsonPath });
  if (!canonical.ok || canonical.contractSemanticDigest !== expectedDigest) {
    writeFilesOrderedSafeSync([
      { path: paths.contractJsonPath, content: previous.json },
      { path: paths.contractMdPath, content: previous.md },
    ], { repositoryRoot: paths.root });
  }
  return canonical;
}

function applyContractSwap(paths, data, result) {
  // Pré-validação sem tocar no par atual: os dados que serão gravados como
  // contract.json têm de produzir o mesmo digest já verificado na decisão.
  if (computeContractSemanticDigest(data) !== result.contractSemanticDigest) {
    const message = 'Digest semântico dos dados diverge do verificado; nada foi gravado.';
    return {
      ...result,
      ok: false,
      failureCode: 'CONTRACT_DIGEST_MISMATCH',
      errors: [message],
      diagnostics: [{ code: 'CONTRACT_DIGEST_MISMATCH', message }],
    };
  }
  return swapContractPair(
    paths,
    `${JSON.stringify(toDecisionAuthoring(data), null, 2)}\n`,
    result.contractText ?? '',
    result.contractSemanticDigest,
  );
}

export async function executeApplyCommand(paths, args, { emit = true } = {}) {
  const finish = (outcome) => { if (emit) emitApplyOutcome(outcome, emitJson); return outcome; };
  const { emitJson, rawPath } = parseApplyArgs(args);
  const decision = resolveDecisionTarget(paths, rawPath);
  const read = readSafeUtf8Text(decision.abs, { repositoryRoot: paths.root, maxBytes: defaultMaxSafeReadBytes });
  if (read.status !== 'OK' || typeof read.text !== 'string') {
    return finish(applyReadFailureOutcome(decision.rel, read.status));
  }
  const result = verifyContract({ repositoryRoot: paths.root, contractPath: decision.abs });
  if (!result.ok) {
    return finish(applyOutcomeFromResult(result, decision.rel));
  }
  const parsed = parseContractJson(read.text);
  if (!parsed.ok) {
    return finish(applyParseFailureOutcome(parsed.diagnostics, decision.rel));
  }
  const canonical = applyContractSwap(paths, parsed.data, result);
  if (!canonical.ok || canonical.contractSemanticDigest !== result.contractSemanticDigest) {
    return finish(applyOutcomeFromResult(canonical, decision.rel));
  }
  let reviewRecorded = false;
  if (canonical.risk === 'normal') {
    await writeReviewStamp({
      stampPath: paths.reviewStampPath,
      contractData: canonical.contractData,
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

function resolveDiagnosticFixHint(diagnostic) {
  if (typeof diagnostic.action === 'string' && diagnostic.action.length > 0) return diagnostic.action;
  return typeof diagnostic.message === 'string' ? diagnostic.message : null;
}

function collectNextErrors(paths, snapshot) {
  if (!snapshot.contract?.present) return [];
  const result = verifyContract({ repositoryRoot: paths.root, contractPath: paths.contractMdPath, skipFileLineChecks: true });
  if (result.ok) return [];
  return (result.diagnostics ?? []).map((diagnostic) => {
    const error = {
      code: typeof diagnostic.code === 'string' ? diagnostic.code : 'CONTRACT_INVALID',
      summary: typeof diagnostic.message === 'string' ? diagnostic.message : null,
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


// --- Protocolo caixa-preta (Fases 1-2): observe/act sobre o fluxo inteiro ---
// O modelo recebe estado + única ação legal + schema/template + erros com
// ponteiro de campo; nenhuma decisão depende de prosa, help ou código do Aegis.
const PROTOCOL_SCHEMA = 'aegis.protocol.v2';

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

const DECISION_PROPERTIES = Object.freeze({
    authorizedFiles: { type: 'array', minItems: 1, items: { type: 'string' } },
    scope: { type: 'array', minItems: 1, items: { type: 'string' } },
    outOfScope: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: { type: 'string' } },
    scenarios: {
      // minItems 1 só vale com tier:"S" elegível; padrão exige 2 (validador).
      type: 'array', minItems: 1,
      items: {
        // [kind, title, given, when, then]
        type: 'array', minItems: 5, maxItems: 5, items: { type: 'string' },
      },
    },
    // Risco omitido = normal; só escalada é declarada (V2a).
    risk: { enum: ['high'], description: 'Omita para normal; declare apenas "high" para escalar.' },
    tier: { enum: ['S'], description: 'Omita=padrão. S: 1 arquivo existente, 1 scope/cenário, sem risco.' },
});
// Sem required: decisão completa ou {patch:{...}} (com scenarios)
// sobre a pré-preenchida projetada em context.prefilled
// (só quando discovery confiante). Handler impõe a forma completa.
const DECISION_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false,
  description: 'Decisão completa (authorizedFiles+scope+scenarios), ou {patch:{campo:valor}} incluindo scenarios se context.prefilled existir.',
  properties: {
    ...DECISION_PROPERTIES,
    patch: { type: 'object', additionalProperties: false, properties: DECISION_PROPERTIES,
      description: 'Corrige só os campos nomeados da decisão pré-preenchida.' },
  },
});

// Com prefilled ofertado, projetar schema cheio + template é prompt
// reenviado à toa (97% do gap com/sem Aegis): a forma já está em
// context.prefilled.decision. Projetado enxuto patch; validação
// interna continua no schema completo (requestedActionSchema).
// Projetado sem prefilled: patch não tem oferta e
// duplicava DECISION_PROPERTIES (~1 KB reenviado a cada turno). Validação
// interna segue DECISION_INPUT_SCHEMA completo (requestedActionSchema).
const PROJECTED_DECISION_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false,
  description: 'authorizedFiles+scope+scenarios[2]; declare_gap se ambíguo.',
  properties: DECISION_PROPERTIES,
});

const PREFILLED_DECISION_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false,
  description: '{patch:{campo:valor}} corrige o delta incluindo scenarios autorados da demanda; decisão completa também vale.',
  properties: {
    patch: { type: 'object' },
  },
});

const ASK_QUESTION_PROPERTIES = Object.freeze({
  assumption: { type: 'string', minLength: 1 },
  challenge: { type: 'string', minLength: 1 },
  consequence: { type: 'string', minLength: 1 },
  evidence: { type: 'string', minLength: 1, description: 'Formato: "UNKNOWN: <não definido>" ou "CONFLITO: demanda diz X, repo faz Y".' },
  options: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'string', minLength: 1 } },
  recommended: { type: 'integer', minimum: 0, maximum: 3 },
  recommendedReason: { type: 'string', minLength: 1 },
  default: { type: 'string', minLength: 1 },
});
const ASK_USER_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false, required: ['trigger', 'questions'],
  description: 'Só ambiguidade material da demanda. Demanda clara vence repo: conflito com formato existente não é lacuna, siga a demanda. Proibido baixar risco/ampliar escopo.',
  properties: {
    trigger: { enum: ['material_gap', 'high_risk', 'irreversible'] },
    questions: {
      type: 'array', minItems: 1, maxItems: 3,
      items: {
        type: 'object', additionalProperties: false,
        required: Object.keys(ASK_QUESTION_PROPERTIES), properties: ASK_QUESTION_PROPERTIES,
      },
    },
  },
});
const GAP_PROPERTIES = Object.freeze({
  assumption: { type: 'string', minLength: 1 },
  default: { type: 'string', minLength: 1 },
  evidence: { type: 'string', minLength: 1, description: 'Formato: "UNKNOWN: <não definido>" ou "CONFLITO: demanda diz X, repo faz Y".' },
  consequence: { type: 'string', minLength: 1 },
});
const DECLARE_GAP_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false, required: ['trigger', 'gaps'],
  description: 'Só ambiguidade material da demanda. Demanda clara vence repo: conflito não é lacuna. Declare default que executaria.',
  properties: {
    trigger: { enum: ['material_gap', 'high_risk', 'irreversible'] },
    // Contexto pequeno do modelo principal p/ agente de perguntas.
    // Sistema guarda e projeta; agente não edita (anti-deriva).
    context: { type: 'object', additionalProperties: false, required: ['summary', 'riskUnderstanding'],
      properties: {
        summary: { type: 'string', minLength: 1, maxLength: 280 },
        riskUnderstanding: { type: 'string', minLength: 1, maxLength: 280 },
      } },
    gaps: { type: 'array', minItems: 1, maxItems: 3, items: {
      type: 'object', additionalProperties: false,
      required: Object.keys(GAP_PROPERTIES), properties: GAP_PROPERTIES,
    } },
  },
});
const FORMULATE_QUESTIONS_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false, required: ['source', 'questions'],
  description: 'Retorne JSON não-vazio: 1 pergunta/lacuna, copie assumption/default/evidence verbatim, options inclui default. Agente vazio/indisponível: source=fallback, fallbackReason e questions=[]; sistema sintetiza.',
  properties: {
    source: { enum: ['question_agent', 'fallback'] },
    fallbackReason: { type: 'string', minLength: 1 },
    questions: { type: 'array', minItems: 0, maxItems: 3, items: {
      type: 'object', additionalProperties: false,
      required: [...Object.keys(ASK_QUESTION_PROPERTIES), 'gapIndex'],
      properties: { ...ASK_QUESTION_PROPERTIES, gapIndex: { type: 'integer', minimum: 0, maximum: 2 } },
    } },
  },
});
const ANSWER_QUESTIONS_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false, required: ['answers'],
  description: 'Uma resposta por pergunta: índice da opção, ou null para valer a recomendada (default registrado).',
  properties: { answers: { type: 'array', minItems: 1, maxItems: 3, items: { type: ['integer', 'null'], minimum: 0, maximum: 3 } } },
});

function readQuestionsState(paths) {
  try {
    const read = readSafeUtf8Text(resolve(paths.runtimeDir, 'questions.json'), { repositoryRoot: paths.root, maxBytes: 65536 });
    if (read.status !== 'OK') return null;
    const parsed = JSON.parse(/** @type {string} */ (read.text));
    return isPlainObject(parsed) && Array.isArray(parsed.questions) ? parsed : null;
  } catch { return null; }
}

function readGapsState(paths) {
  try {
    const read = readSafeUtf8Text(resolve(paths.runtimeDir, 'gaps.json'), { repositoryRoot: paths.root, maxBytes: 65536 });
    if (read.status !== 'OK') return null;
    const parsed = JSON.parse(/** @type {string} */ (read.text));
    return isPlainObject(parsed) && Array.isArray(parsed.gaps) ? parsed : null;
  } catch { return null; }
}

function readPrefilled(paths) {
  try {
    const read = readSafeUtf8Text(resolve(paths.runtimeDir, 'prefilled.json'), { repositoryRoot: paths.root, maxBytes: 65536 });
    if (read.status !== 'OK') return null;
    const parsed = JSON.parse(/** @type {string} */ (read.text));
    return isPlainObject(parsed) && isPlainObject(parsed.decision) ? parsed : null;
  } catch { return null; }
}

// Demanda verbatim persistida no brief-meta: reaparece onde ela se perde
// (human_seal antes de implementar, reparo de submit_decision pós-stub).
// Evidência, não estado: fora do hash de revision (ver protocolRevision).
function readDemand(paths, contractBaseCommitSha = null) {
  try {
    const read = readSafeUtf8Text(paths.briefMetaPath, { repositoryRoot: paths.root, maxBytes: 65536 });
    if (read.status !== 'OK') return null;
    const meta = JSON.parse(/** @type {string} */ (read.text));
    if (!isPlainObject(meta) || typeof meta.intent !== 'string' || !meta.intent.trim()) return null;
    if (contractBaseCommitSha && meta.baseCommitSha && meta.baseCommitSha !== contractBaseCommitSha) return null;
    const marker = ' [demanda truncada]';
    return Buffer.byteLength(meta.intent, 'utf8') <= 4096
      ? meta.intent
      : `${truncateUtf8Bytes(meta.intent, 4096 - Buffer.byteLength(marker, 'utf8'))}${marker}`;
  } catch { return null; }
}

function questionProvenance(state) {
  if (!state?.answers) return [];
  const viaBySource = { question_agent: ' via agente-perguntas', fallback: ' via fallback' };
  const via = viaBySource[state.source] ?? '';
  return state.questions.map((q, i) => {
    const idx = state.answers[i] ?? q.recommended;
    return `humano${via}: ${q.assumption} -> ${q.options[idx]}`;
  });
}

function protocolActor(state, actionId) {
  if (actionId === null) return 'done';
  if (['human_seal', 'configure_reviewer', 'answer_questions'].includes(actionId)) return 'human';
  if (actionId === 'formulate_questions') return 'question_agent';
  if (actionId === 'attest_review' || actionId === 'attest_diff_review') return 'reviewer';
  return 'model';
}

/** @type {Array<[RegExp, string]>} */
const ERROR_CATEGORIES = [
  [/^STATE/u, 'STATE'], [/REVIEW/u, 'REVIEW'],
  [/SEAL|STAMP/u, 'SEAL'], [/CHECK|^CLOSE|STAGED|TEST/u, 'CHECK'],
  [/^(?:CONTRACT|INPUT|INVALID)/u, 'INPUT'],
  [/GUARD|SCOPE|OUTSIDE|UNAUTHORIZED/u, 'SCOPE'], [/DOCTOR|ENV|CONFIG|HOOK/u, 'ENV'],
];

function errorCategory(code) {
  return ERROR_CATEGORIES.find(([pattern]) => pattern.test(code))?.[1] ?? 'INTERNAL';
}

// Evidência projetada limitada: o checker diagnostica (summary/fixHint/
// details); cortar isso do envelope obriga o modelo a adivinhar e repetir
// a ação (loop medido no smoke ao vivo). Teto ~2 KB por erro.
const EVIDENCE_SUMMARY_MAX = 240;
const EVIDENCE_FIX_HINT_MAX = 360;
const EVIDENCE_DETAIL_LINES_MAX = 5;
const EVIDENCE_DETAIL_LINE_MAX = 300;

function boundedEvidenceText(value, max) {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const text = value.trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function boundedEvidenceDetails(details) {
  if (!Array.isArray(details)) return null;
  const lines = details
    .flatMap((detail) => String(detail ?? '').split('\n'))
    .map((line) => boundedEvidenceText(line, EVIDENCE_DETAIL_LINE_MAX))
    .filter((line) => line !== null)
    .slice(0, EVIDENCE_DETAIL_LINES_MAX);
  return lines.length > 0 ? lines : null;
}

function projectedEvidence(error) {
  const evidence = {};
  const summary = boundedEvidenceText(error?.summary ?? error?.message, EVIDENCE_SUMMARY_MAX);
  if (summary) evidence.summary = summary;
  const fixHint = boundedEvidenceText(error?.fixHint, EVIDENCE_FIX_HINT_MAX);
  if (fixHint) evidence.fixHint = fixHint;
  const details = boundedEvidenceDetails(error?.details);
  if (details) evidence.details = details;
  return evidence;
}

function protocolFix(category, actionId, code) {
  // CHECK falhando não se corrige repetindo close: editar e só então fechar.
  if (category === 'CHECK' && actionId === 'close') return { kind: 'edit_then_retry', action: actionId };
  // Reviewer não configurado é decisão humana/de projeto, não retry do modelo.
  if (code === 'REVIEWER_NOT_CONFIGURED' || code === 'REVIEWER_CONFIG_HUMAN_REQUIRED') {
    return { kind: 'human_config', action: 'configure_reviewer' };
  }
  // Sem ação legal (terminal/unknown) não inventa fix.action.
  return actionId ? { action: actionId } : {};
}

// fix.action só pode nomear a ação legal do próprio envelope; qualquer outro
// alvo é omitido (o modelo segue action.id, nunca um atalho divergente).
function alignErrorFixActions(envelope) {
  const legalActionId = envelope?.action?.id ?? null;
  const errors = (envelope?.errors ?? []).map((error) => {
    if (!error?.fix || error.fix.action === undefined || error.fix.action === legalActionId) return error;
    const { action: _divergent, ...fix } = error.fix;
    const aligned = { ...error };
    if (Object.keys(fix).length > 0) aligned.fix = fix;
    else aligned.fix = {};
    return aligned;
  });
  return { ...envelope, errors };
}

// STATE_*/INPUT_*: repetir o mesmo pedido não resolve (re-observe ou corrija
// a forma); erros de contrato corrigíveis seguem retryable.
function isRetryableProtocolError(code, category) {
  if (['INTERNAL', 'SEAL'].includes(category)) return false;
  if (code.startsWith('STATE_') || code.startsWith('INPUT_')) return false;
  return !['ENV_UNRECOVERABLE', 'REVIEWER_NOT_CONFIGURED', 'REVIEWER_CONFIG_HUMAN_REQUIRED'].includes(code);
}

function inputFieldInvalidSummary(code, field) {
  if (code !== 'INPUT_FIELD_INVALID') return undefined;
  return `Campo inválido ou desconhecido${field ? ` em ${field}` : ''}: use exatamente os campos do inputSchema/template desta ação, sem campos extras.`;
}

function normalizeProtocolError(error, actionId) {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'INTERNAL';
  const category = errorCategory(code);
  /** @type {any} */
  const normalized = {
    code,
    category,
    retryable: isRetryableProtocolError(code, category),
    fix: protocolFix(category, actionId, code),
    ...projectedEvidence(error),
  };
  const field = error?.field ?? error?.evidence?.field;
  if (typeof field === 'string' && field) {
    normalized.field = field;
    normalized.fix.field = field;
  }
  normalized.summary ??= inputFieldInvalidSummary(code, field);
  return normalized;
}

const EMPTY_INPUT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: false, properties: {} });
const ATTEST_PROPERTIES = Object.freeze({
  verdict: { enum: ['PASS'] },
  reviewer: { type: 'string', minLength: 1 },
  reviewDigest: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
});
const ATTEST_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false, required: ['verdict'], properties: ATTEST_PROPERTIES,
});
// Risco alto: schema honesto — gate exige reviewer configurado + digest.
const ATTEST_HIGH_INPUT_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false,
  required: ['verdict', 'reviewer', 'reviewDigest'], properties: ATTEST_PROPERTIES,
});

function projectedInputSchema(actionId, context, schemaByAction) {
  if (actionId === 'submit_decision' && context?.prefilled?.decision) return PREFILLED_DECISION_INPUT_SCHEMA;
  if (schemaByAction[actionId]) return schemaByAction[actionId];
  const isAttest = actionId === 'attest_review' || actionId === 'attest_diff_review';
  if (!isAttest) return EMPTY_INPUT_SCHEMA;
  return context?.risk === 'high' ? ATTEST_HIGH_INPUT_SCHEMA : ATTEST_INPUT_SCHEMA;
}

function buildProtocolAction(actionId, allowedWrites, context) {
  if (actionId === null) return null;
  // Ordem cache-estável: parte fixa da ação (id/schema/template) antes do
  // context volátil (digest/treeSha), para o prefixo repetido entre voltas
  // ser cacheável pelo provedor em vez de quebrar no primeiro campo único.
  const action = { id: actionId, allowedWrites };
  const schemaByAction = {
    submit_decision: PROJECTED_DECISION_INPUT_SCHEMA, ask_user: ASK_USER_INPUT_SCHEMA,
    declare_gap: DECLARE_GAP_INPUT_SCHEMA, formulate_questions: FORMULATE_QUESTIONS_INPUT_SCHEMA,
    answer_questions: ANSWER_QUESTIONS_INPUT_SCHEMA,
    start: { type: 'object', additionalProperties: false, required: ['demand'],
      properties: { demand: { type: 'string', minLength: 1 } } },
  };
  action.inputSchema = projectedInputSchema(actionId, context, schemaByAction);
  if (actionId === 'submit_decision' && !context?.prefilled?.decision) action.template = buildDecisionTemplate();
  if (context && Object.keys(context).length > 0) action.context = context;
  return action;
}

/** @param {string | null} actionId @param {any} snapshot @param {string | null} reviewerId @param {string | null} [blockedActionId] */
function protocolContext(actionId, snapshot, reviewerId, blockedActionId = null) {
  const contract = snapshot?.contract ?? {};
  const base = { contractSemanticDigest: contract.semanticDigest, risk: contract.risk };
  const expectedTestNames = (contract.scenarioTitles ?? []).map((sc) => `${sc.id} ${sc.title}`);
  const contexts = {
    // Cortes de vazamento de turnos: governança é do sistema; envelope entrega
    // cadeia pronta, nomes exatos e parada humana p/ modelo não gastar turno
    // acionando transição serial, reparando casamento cenário×teste no escuro,
    // rodando shell redundante ou tentando selo humano.
    start: {
      chain: 'then:[{action:"submit_decision",payload:<decision>}] na mesma chamada',
      instruction: 'Não escreva código/teste de produto antes do selo; allowedWrites pré-selo é só contrato. Tarefa de 1 arquivo elegível: tier:"S".',
    },
    submit_decision: {
      instruction: 'Não escreva produto antes do selo. Cenários cobrem cada literal de erro/valor e ordem de validação da demanda, reescritos exatos, não formato análogo do repo. Testes folha "AC-N <título do cenário>".',
    },
    close: {
      expectedTestNames,
      // Medido na demanda grande 2: ação=close projetada logo após o selo fez
      // o modelo fechar antes de implementar, ler arquivos :novo inexistentes
      // e derivar para o formato existente do repo. A instrução nomeia a ordem.
      instruction: 'Implemente antes de close, só nos allowedWrites (:novo = criar, sem ler); testes folha expectedTestNames exatos; literais da demanda/contrato vencem formato do repo. close roda testes/check/gate; sem shell de teste antes.',
    },
    attest_review: { stage: 'S4.1', ...base, requiredReviewerId: reviewerId },
    attest_diff_review: {
      stage: 'S4.2', ...base, requiredReviewerId: reviewerId,
      treeSha: snapshot.trust.mechanical.treeSha,
    },
    configure_reviewer: {
      stage: blockedActionId === 'attest_diff_review' ? 'S4.2' : 'S4.1', ...base,
      requiredReviewerId: null, configPath: '.harness/config/project.json', configKey: 'independentReviewerId',
      summary: 'Contrato de risco alto exige reviewer independente, mas independentReviewerId não está configurado.',
      fixHint: 'Humano/projeto deve configurar independentReviewerId em .harness/config/project.json; depois observe projeta attest_review. O modelo executor não deve se auto-configurar como revisor.',
    },
    human_seal: { authorizedPaths: contract.authorizedPaths, expectedTestNames, instruction: 'Pare: selo é humano (TTY). Confirmado, sem observe: implemente authorizedPaths seguindo context.demand (normativo; literais vencem formato do repo), testes expectedTestNames, close com revision de context.afterSeal.' },
  };
  return contexts[actionId] ?? {};
}

/**
 * Envelope caixa-preta: estado, ator, única ação legal e erros estruturados.
 * Sem command em string, sem rules em prosa, sem placeholder. Um
 * `contract.md` sem `contract.json` aparece como contrato inválido
 * (CONTRACT_MD_ONLY) cuja ação legal é `submit_decision`.
 */
// Kind desconhecido/ausente (ou complete fora de READY_TO_COMMIT) nunca é
// terminal: sem ação legal conhecida o envelope é erro, ator humano.
function isUnknownProtocolKind(snapshot) {
  const kind = snapshot?.nextAction?.kind;
  if (!PROTOCOL_ACTION_BY_KIND.has(kind)) return true;
  return kind === 'complete' && snapshot?.state !== 'READY_TO_COMMIT';
}

/** @param {any} options */
function resolveEnvelopeAction({ snapshot, unknownKind, reviewerId }) {
  const resolvedActionId = unknownKind
    ? null
    : PROTOCOL_ACTION_BY_KIND.get(snapshot.nextAction?.kind) ?? null;
  // Alto risco sem reviewer configurado: estado humano explícito em vez de
  // mandar o modelo repetir attest_review (deadlock medido no A/B pareado).
  // Configurar quem revisa é decisão humana; modelo não se auto-configura.
  const reviewerMissing = snapshot.contract?.risk === 'high' && !reviewerId
    && (resolvedActionId === 'attest_review' || resolvedActionId === 'attest_diff_review');
  return {
    resolvedActionId,
    actionId: reviewerMissing ? 'configure_reviewer' : resolvedActionId,
    allowedWrites: reviewerMissing ? [] : [...snapshot.allowedWrites],
  };
}

function gapsContext(gapsState) {
  return {
    gaps: gapsState.gaps, trigger: gapsState.trigger, context: gapsState.context ?? null, role: 'devil_advocate',
    instruction: 'JSON não-vazio, 1 pergunta/lacuna: copie assumption/default/evidence verbatim; challenge difere da assumption; options inclui default; recommended+razão. Não baixe risco/amplie escopo.',
    fallback: 'Sem saída válida: source=fallback, fallbackReason, questions=[]; sistema sintetiza pergunta determinística e registra origem.',
  };
}

function envelopeQuestionsContext(options) {
  const { actionId, questionsState, gapsState } = options;
  const preContract = actionId === 'submit_decision';
  const pendingQuestions = preContract && questionsState && !questionsState.answers;
  const pendingGaps = preContract && gapsState && !questionsState;
  const context = questionsContextFor({ ...options, pendingQuestions, pendingGaps });
  let effectiveActionId = actionId;
  if (pendingGaps) effectiveActionId = 'formulate_questions';
  if (pendingQuestions) effectiveActionId = 'answer_questions';
  return { pendingQuestions: pendingQuestions || pendingGaps, effectiveActionId, context };
}

function questionsContextFor({ actionId, snapshot, reviewerId, resolvedActionId, questionsState, gapsState, pendingQuestions, pendingGaps }) {
  let context = protocolContext(actionId, snapshot, reviewerId, resolvedActionId);
  if (pendingQuestions) context = { questions: questionsState.questions, trigger: questionsState.trigger, source: questionsState.source ?? null, context: questionsState.context ?? null };
  if (pendingGaps) context = gapsContext(gapsState);
  if (actionId === 'submit_decision' && questionsState && questionsState.answers) {
    context.answeredQuestions = questionProvenance(questionsState);
  }
  return context;
}

function buildEnvelopeAction({ actionId, allowedWrites, context, questionsState, gapsState }) {
  const built = buildProtocolAction(actionId, allowedWrites, context);
  // Segunda ação legal pré-contrato (1 rodada): escape de incerteza.
  // Alto risco/irreversível: sistema recomenda o gatilho mesmo sem
  // declaração do modelo (contexto, não obrigação).
  if (built && actionId === 'submit_decision' && !questionsState && !gapsState) {
    // Divulgação progressiva: alternativas são escape raro (0 usos nas
    // medições live) e seus schemas cheios eram 52% do envelope
    // submit_decision, reenviados a cada turno do histórico. Template
    // enxuto basta p/ preencher; erro de campo projeta schema completo
    // da ação tentada (payloadFieldError via buildProtocolAction).
    built.alternatives = [
      {
        id: 'declare_gap', allowedWrites: [],
        template: { trigger: 'material_gap|high_risk|irreversible', context: { summary: '<problema, ≤280>', riskUnderstanding: '<risco, ≤280>' }, gaps: [{ assumption: '<o que assumiria>', default: '<o que executaria>', evidence: 'UNKNOWN: <não definido> ou CONFLITO: demanda diz X, repo faz Y', consequence: '<se errar>' }] },
        context: { maxRounds: 1, maxQuestions: 3, systemTrigger: 'high_risk_or_irreversible', nextActor: 'question_agent', guard: 'Demanda clara vence repo; declare só ambiguidade material da demanda.' },
      },
      {
        id: 'ask_user', allowedWrites: [],
        context: { fallback: 'direto sem agente; prefira declare_gap (template acima)' },
      },
    ];
  }
  return built;
}

function unknownKindError(nextAction) {
  return { code: 'STATE_ACTION_UNKNOWN', summary: `nextAction.kind desconhecido ou inconsistente: ${String(nextAction?.kind ?? 'ausente')}` };
}

function attachDemandContext(context, effectiveActionId, demand) {
  if (effectiveActionId === 'human_seal' && demand) context.demand = demand;
}

function attachPrefilledContext(context, effectiveActionId, prefilled) {
  if (effectiveActionId !== 'submit_decision' || !prefilled?.decision) return;
  context.prefilled = { decision: prefilled.decision, provenance: prefilled.provenance ?? null,
    instruction: 'Arquivos/escopo pré-validados: responda {patch:{scenarios:[...]}} autorando cenários com literais exatos da demanda, ou decisão completa.' };
}

// Pós-selo sem observe nem STATE_STALE: a revision do envelope close é
// determinística (estado/contexto/digest), então o envelope human_seal já
// a entrega. Medido: sem isto o modelo gastava observe ou um close stale.
/** @param {any} context @param {{ unknownKind: boolean, effectiveActionId: string | null, snapshot: any, reviewerId: string | null }} options */
function attachAfterSeal(context, { unknownKind, effectiveActionId, snapshot, reviewerId }) {
  if (unknownKind || effectiveActionId !== 'human_seal') return;
  context.afterSeal = afterSealCloseAction(snapshot, reviewerId);
}

/** @param {any} snapshot @param {string | null} reviewerId */
function afterSealCloseAction(snapshot, reviewerId) {
  const contract = snapshot.contract;
  const closeAllowedWrites = [...new Set([
    '.harness/runtime/contract.json', '.harness/runtime/decision.json',
    ...(contract.authorizedPaths ?? []),
  ])].sort(compareCodeUnits);
  return {
    action: 'close',
    revision: protocolRevision({
      state: 'IMPLEMENTING', actionId: 'close', allowedWrites: closeAllowedWrites,
      contract, normalizedErrors: [], context: protocolContext('close', snapshot, reviewerId),
      nextActionKind: 'run_check',
    }),
  };
}

/** @param {{ snapshot: any, errors?: any[], reviewerId?: string | null, questionsState?: any, gapsState?: any, prefilled?: any, demand?: string | null }} options */
export function buildProtocolEnvelope({ snapshot, errors = [], reviewerId = null, questionsState = null, gapsState = null, prefilled = null, demand = null }) {
  const { state, nextAction, contract } = snapshot;
  const unknownKind = isUnknownProtocolKind(snapshot);
  const { resolvedActionId, actionId, allowedWrites } = resolveEnvelopeAction({
    snapshot, unknownKind, reviewerId,
  });
  // Motivo vai no context, não em errors: transição bem-sucedida para estado
  // humano não é falha da ação anterior (exit/isError induziria retry).
  const { pendingQuestions, effectiveActionId, context } = envelopeQuestionsContext({ actionId, snapshot, reviewerId, resolvedActionId, questionsState, gapsState });
  attachPrefilledContext(context, effectiveActionId, prefilled);
  attachDemandContext(context, effectiveActionId, demand);
  const allErrors = unknownKind ? [unknownKindError(nextAction), ...errors] : errors;
  const normalizedErrors = allErrors.map((error) => normalizeProtocolError(error, actionId));
  attachAfterSeal(context, { unknownKind, effectiveActionId, snapshot, reviewerId });
  // Envelope cache-estável: prefixo fixo (protocol/state/actor/action) e
  // campos voláteis (errors com evidência, revision) no fim. A revision muda
  // a cada transição; no início, ela invalidava o cache de prompt do envelope
  // inteiro a cada volta (causa medida do custo residual do caixa-preta).
  // O valor da revision continua ligando contexto/nextActionKind (loop).
  return alignErrorFixActions({
    protocol: PROTOCOL_SCHEMA,
    state,
    actor: unknownKind ? 'human' : protocolActor(state, effectiveActionId),
    action: buildEnvelopeAction({ actionId: effectiveActionId, allowedWrites: pendingQuestions ? [] : allowedWrites, context, questionsState, gapsState }),
    errors: normalizedErrors,
    revision: protocolRevision({
      state, actionId: effectiveActionId, allowedWrites, contract, normalizedErrors, context,
      nextActionKind: nextAction?.kind ?? null,
    }),
  });
}

/** @param {any} options */
function protocolRevision({ state, actionId, allowedWrites, contract, normalizedErrors, context, nextActionKind }) {
  // A revisão vincula o contexto da ação (stage, reviewer exigido, treeSha,
  // digest/risco): mudar qualquer um invalida um act montado antes.
  // context.demand é evidência normativa, não estado: fora do hash, senão
  // anexá-la no human_seal/reparo quebraria a revision ecoada (STATE_STALE).
  const { demand: _demand, ...hashedContext } = context ?? {};
  return canonicalDigest({
    state, actionId, allowedWrites, nextActionKind, context: hashedContext,
    contractDigest: contract.semanticDigest ?? null,
    risk: contract.risk ?? null,
    authorizedPaths: contract.authorizedPaths,
    errors: normalizedErrors.map(({ code, field }) => ({ code, field: field ?? null })),
  });
}

function observeEnvelope(paths) {
  const snapshot = deriveTrustState({ repositoryRoot: paths.root, paths, mode: 'guard' });
  // Terminal inequívoco: pós-CLOSE_PASS (index staged = check aprovado) o
  // observe projeta done, não close de novo; sem stage válido, close continua.
  if (snapshot.state === 'READY_TO_COMMIT' && snapshot.nextAction?.kind === 'verify_staged') {
    const staged = verifyStagedCheckPass({
      repositoryRoot: paths.root,
      contractPath: paths.contractMdPath,
      contractVerifiedPath: paths.contractVerifiedPath,
      stampPath: paths.lastCheckPath,
    });
    if (staged.ok) snapshot.nextAction = { kind: 'complete', command: null, reason: staged.reason };
  }
  /** @type {string | null} */
  let reviewerId = null;
  try { reviewerId = loadProjectConfig(paths.root).independentReviewerId ?? null; } catch { reviewerId = null; }
  return buildProtocolEnvelope({ snapshot, errors: collectNextErrors(paths, snapshot), reviewerId, questionsState: readQuestionsState(paths), gapsState: readGapsState(paths), prefilled: readPrefilled(paths), demand: readDemand(paths, snapshot.contract?.baseCommitSha) });
}

export function executeObserveCommand(paths, args) {
  parseJsonOnlyArgs(args);
  process.stdout.write(`${JSON.stringify(observeEnvelope(paths))}\n`);
}

/** @param {any} rawEnvelope @param {any} [result] */
function buildProtocolPayload(rawEnvelope, result = null) {
  const envelope = alignErrorFixActions(rawEnvelope);
  // result/evidence antes da revision: revision continua sendo o último
  // campo volátil do envelope (prefixo cacheável máximo).
  const { revision, ...rest } = envelope;
  return result ? { ...rest, result, revision } : { ...rest, revision };
}

/** @param {any} payload */
function emitProtocolPayload(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  if (payload.errors.length > 0) process.exitCode = 1;
  return payload;
}

/** @param {any} envelope @param {any} [result] */
function emitProtocol(envelope, result = null) {
  return emitProtocolPayload(buildProtocolPayload(envelope, result));
}

// Teto do pedido act: a decisão cabe folgado; acima disso é abuso/erro
// de forma, não payload legítimo. Documentado aqui como fonte única.
const ACT_STDIN_MAX_BYTES = 262_144;

async function readStdinJson() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > ACT_STDIN_MAX_BYTES) throw new Error('INPUT_TOO_LARGE');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  return JSON.parse(text);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Forma do pedido: objeto plano, só action/revision/payload, tipos exatos.
// Retorna o ponteiro do campo inválido ou null.
function invalidRequestField(request) {
  if (!isPlainObject(request)) return '/';
  for (const key of Object.keys(request)) {
    if (!['action', 'revision', 'payload', 'then'].includes(key)) return `/${key}`;
  }
  if (typeof request.action !== 'string' || request.action.length === 0) return '/action';
  if (typeof request.revision !== 'string' || request.revision.length === 0) return '/revision';
  if (request.payload !== undefined && !isPlainObject(request.payload)) return '/payload';
  return invalidThenField(request.then);
}

function invalidThenField(then) {
  if (then === undefined) return null;
  if (!Array.isArray(then) || then.length > 3) return '/then';
  for (let i = 0; i < then.length; i += 1) {
    const step = then[i];
    if (!isPlainObject(step)) return `/then/${i}`;
    for (const key of Object.keys(step)) {
      if (!['action', 'payload'].includes(key)) return `/then/${i}/${key}`;
    }
    if (typeof step.action !== 'string' || step.action.length === 0) return `/then/${i}/action`;
    if (step.payload !== undefined && !isPlainObject(step.payload)) return `/then/${i}/payload`;
  }
  return null;
}

function invalidPayloadStringField(value, schema, pointer) {
  if (typeof value !== 'string') return pointer;
  if (schema.minLength !== undefined && value.length < schema.minLength) return pointer;
  if (schema.maxLength !== undefined && value.length > schema.maxLength) return pointer;
  if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return pointer;
  return null;
}

function invalidPayloadArrayField(value, schema, pointer) {
  if (!Array.isArray(value)) return pointer;
  if (schema.minItems !== undefined && value.length < schema.minItems) return pointer;
  if (schema.maxItems !== undefined && value.length > schema.maxItems) return pointer;
  for (let i = 0; i < value.length; i += 1) {
    const bad = schema.items ? invalidPayloadValueField(value[i], schema.items, `${pointer}/${i}`) : null;
    if (bad) return bad;
  }
  return null;
}

function invalidIntegerField(value, schema, pointer) {
  if (!Number.isInteger(value)) return pointer;
  if (schema.minimum !== undefined && value < schema.minimum) return pointer;
  if (schema.maximum !== undefined && value > schema.maximum) return pointer;
  return null;
}

function invalidPayloadValueField(value, schema, pointer) {
  if (schema.enum && !schema.enum.includes(value)) return pointer;
  if (Array.isArray(schema.type) && value === null && schema.type.includes('null')) return null;
  if (schema.type === 'integer' || (Array.isArray(schema.type) && schema.type.includes('integer'))) {
    return invalidIntegerField(value, schema, pointer);
  }
  if (schema.type === 'string') return invalidPayloadStringField(value, schema, pointer);
  if (schema.type === 'array') return invalidPayloadArrayField(value, schema, pointer);
  if (schema.type === 'object') return invalidPayloadObjectField(value, schema, pointer);
  return null;
}

function invalidPayloadObjectField(value, schema, pointer) {
  if (!isPlainObject(value)) return pointer;
  const properties = schema.properties ?? {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!(key in properties)) return `${pointer}/${key}`;
    }
  }
  for (const key of schema.required ?? []) {
    if (value[key] === undefined) return `${pointer}/${key}`;
  }
  for (const [key, propSchema] of Object.entries(properties)) {
    if (value[key] === undefined) continue;
    const bad = invalidPayloadValueField(value[key], propSchema, `${pointer}/${key}`);
    if (bad) return bad;
  }
  return null;
}

// Payload contra o inputSchema projetado da ação legal (additionalProperties
// false incluso). submit_decision sem payload mantém INPUT_PAYLOAD_REQUIRED.
function legalActionIds(current) {
  return [current.action?.id, ...(current.action?.alternatives ?? []).map((a) => a.id)].filter(Boolean);
}
function requestedActionSchema(request, current) {
  // submit_decision com prefilled projeta schema enxuto; validar no completo.
  if (request?.action === 'submit_decision') return DECISION_INPUT_SCHEMA;
  if (request?.action === current.action?.id) return current.action?.inputSchema;
  // Alternativas projetam só template (divulgação progressiva); validação
  // usa o schema interno, não o projetado.
  const internal = { declare_gap: DECLARE_GAP_INPUT_SCHEMA, ask_user: ASK_USER_INPUT_SCHEMA };
  return internal[request?.action]
    ?? (current.action?.alternatives ?? []).find((a) => a.id === request?.action)?.inputSchema;
}

function invalidPayloadField(request, current) {
  // Ações humanas projetadas respondem com o erro próprio do handler
  // (SEAL_HUMAN_REQUIRED/REVIEWER_CONFIG_HUMAN_REQUIRED), não forma.
  if (current.action?.id === 'human_seal' || current.action?.id === 'configure_reviewer') return null;
  const schema = requestedActionSchema(request, current);
  if (!schema || request.payload === undefined) return null;
  return invalidPayloadObjectField(request.payload, schema, '/payload');
}

/** @param {any} [current] */
function internalProtocolEnvelope(current = null) {
  const base = current ?? {
    protocol: PROTOCOL_SCHEMA, revision: null, state: null, actor: 'human', action: null,
  };
  return {
    ...base,
    errors: [normalizeProtocolError({
      code: 'INTERNAL',
      summary: 'Erro interno ao executar a ação; observe de novo antes de repetir.',
    }, base.action?.id ?? null)],
  };
}

/** @param {any} options */
function actHandlers({ paths, current, request, close, start, recordReview }) {
  const payload = request.payload ?? {};
  return {
    human_seal: () => buildProtocolPayload({ ...current, errors: [normalizeProtocolError({ code: 'SEAL_HUMAN_REQUIRED' }, 'human_seal')] }),
    configure_reviewer: () => buildProtocolPayload({
      ...current,
      errors: [normalizeProtocolError({
        code: 'REVIEWER_CONFIG_HUMAN_REQUIRED',
        field: '.harness/config/project.json',
        summary: 'Configurar o reviewer independente é decisão humana/de projeto.',
        fixHint: 'Humano deve definir independentReviewerId em .harness/config/project.json e então observar de novo; o modelo não se auto-configura.',
      }, 'configure_reviewer')],
    }),
    submit_decision: () => actSubmitDecision(paths, current, request),
    ask_user: () => actAskUser(paths, current, request),
    declare_gap: () => actDeclareGap(paths, current, request),
    formulate_questions: () => actFormulateQuestions(paths, current, request),
    answer_questions: () => actAnswerQuestions(paths, current, request),
    start: () => (typeof start === 'function' ? actStart(paths, current, payload, start) : null),
    attest_review: () => (typeof recordReview === 'function' ? actAttest(paths, current, payload, recordReview) : null),
    attest_diff_review: () => (typeof recordReview === 'function' ? actAttest(paths, current, payload, recordReview) : null),
    close: () => (typeof close === 'function' ? actClose(paths, close) : null),
  };
}

// Retorna envelope de erro de forma/gate, ou null se o pedido pode executar.
function actRequestErrorEnvelope(request, current, legalAction) {
  // Kind desconhecido: envelope de erro já projetado, nunca done/unsupported.
  if (legalAction === null && current.errors.some((e) => e.code === 'STATE_ACTION_UNKNOWN')) {
    return current;
  }
  const badRequestField = invalidRequestField(request);
  if (badRequestField) {
    return {
      ...current,
      errors: [normalizeProtocolError({ code: 'INPUT_FIELD_INVALID', field: badRequestField }, legalAction)],
    };
  }
  const gateError = actGateError(request, current, legalAction);
  if (gateError) return { ...current, errors: [gateError] };
  const badPayloadField = invalidPayloadField(request, current);
  if (badPayloadField) {
    return {
      ...current,
      errors: [normalizeProtocolError({ code: 'INPUT_FIELD_INVALID', field: badPayloadField }, legalAction)],
    };
  }
  return null;
}

async function readActRequest(paths) {
  try {
    return { request: await readStdinJson(), errorEnvelope: null };
  } catch (error) {
    const current = observeEnvelope(paths);
    const code = error instanceof Error && error.message === 'INPUT_TOO_LARGE'
      ? 'INPUT_TOO_LARGE' : 'INPUT_INVALID_JSON';
    return {
      request: null,
      errorEnvelope: {
        ...current,
        errors: [normalizeProtocolError({ code, field: '/' }, current.action?.id ?? null)],
      },
    };
  }
}

/**
 * act: executa só a ação legal do estado atual, com revisão esperada.
 * Fase 2 cobre o protocolo completo: start, submit_decision, attest_review,
 * human_seal (projetado, ator humano), close e
 * attest_diff_review. Nenhuma ação exige ler código/docs/help do Aegis.
 * @param {any} paths
 * @param {string[]} args
 * @param {{ close?: () => Promise<any>, start?: (demand: string) => Promise<any>, recordReview?: (input: any) => Promise<any> }} [options]
 */
export async function executeActCommand(paths, args, options = {}) {
  parseJsonOnlyArgs(args);
  let current = null;
  try {
    const read = await readActRequest(paths);
    if (read.errorEnvelope) {
      current = read.errorEnvelope;
      return emitProtocol(current);
    }
    const request = read.request;
    current = observeEnvelope(paths);
    const legalAction = current.action?.id ?? null;
    const requestError = actRequestErrorEnvelope(request, current, legalAction);
    if (requestError) return emitProtocol(requestError);
    return emitProtocolPayload(await executeActChain(paths, request, options));
  } catch {
    // Handler/observe lançou: envelope INTERNAL, nunca stack nem silêncio.
    return emitProtocol(internalProtocolEnvelope(current));
  }
}

// Ação composta: `then` encadeia passos já decididos pelo modelo numa única
// chamada (start+submit_decision, close+attest_diff_review+close,
// submit_decision). Cada passo revalida estado/revision/gates no servidor;
// a cadeia para em erro, ator humano ou ação seguinte ilegal — nunca
// atravessa human_seal/configure_reviewer nem fabrica verdict de reviewer:
// attest só roda com payload explícito e schema do risco vigente.
const CHAIN_MAX_STEPS = 4;
const CHAIN_HUMAN_ACTIONS = new Set(['human_seal', 'configure_reviewer', 'ask_user', 'answer_questions', 'declare_gap', 'formulate_questions']);

/** @param {any} payload @param {any} nextStep @param {string | null} legal */
function chainStopReason(payload, nextStep, legal) {
  if (payload.errors.length > 0) return 'error';
  if (payload.actor === 'done') return 'done';
  if (['human', 'question_agent'].includes(payload.actor) || CHAIN_HUMAN_ACTIONS.has(nextStep?.action)) return 'human';
  if (CHAIN_HUMAN_ACTIONS.has(/** @type {string} */ (legal))) return 'human';
  if (nextStep?.action !== legal && !(payload.action?.alternatives ?? []).some((a) => a.id === nextStep?.action)) return 'illegal';
  return null;
}

function recordChainStep(steps, state, action, payload) {
  steps.push({ action: action ?? null, code: payload.result?.code ?? null });
  if (payload.evidence) state.evidence = payload.evidence;
}

async function runChainSteps({ paths, chain, payload, steps, state, options }) {
  for (const nextStep of chain) {
    const legal = payload.action?.id ?? null;
    const reason = chainStopReason(payload, nextStep, legal);
    if (reason) return { payload, chainStopped: { requested: nextStep?.action ?? null, legal, reason } };
    payload = await runActStep(paths, { action: nextStep.action, revision: payload.revision, payload: nextStep.payload ?? {} }, options);
    recordChainStep(steps, state, nextStep.action, payload);
  }
  return { payload, chainStopped: null };
}

/** @param {any} paths @param {any} request @param {any} options */
async function executeActChain(paths, request, options) {
  const chain = Array.isArray(request?.then) ? request.then.slice(0, CHAIN_MAX_STEPS - 1) : [];
  const steps = [];
  const state = {};
  const first = await runActStep(paths, request, options);
  recordChainStep(steps, state, request?.action, first);
  const { payload, chainStopped } = await runChainSteps({ paths, chain, payload: first, steps, state, options });
  if (steps.length === 1 && !chainStopped) return payload;
  const { revision, result, evidence: _evidence, ...rest } = payload;
  return {
    ...rest,
    ...(state.evidence ? { evidence: state.evidence } : {}),
    result: { ...(result ?? {}), steps, ...(chainStopped ? { chainStopped } : {}) },
    revision,
  };
}

/** @param {any} paths @param {any} request @param {{ close?: () => Promise<any>, start?: (demand: string) => Promise<any>, recordReview?: (input: any) => Promise<any> }} [options] */
async function runActStep(paths, request, { close, start, recordReview } = {}) {
  const current = observeEnvelope(paths);
  const legalAction = current.action?.id ?? null;
  const requestError = actRequestErrorEnvelope(request, current, legalAction);
  if (requestError) return buildProtocolPayload(requestError);
  const handlers = actHandlers({ paths, current, request, close, start, recordReview });
  const handled = await handlers[request.action]?.();
  if (handled) return handled;
  return buildProtocolPayload({ ...current, errors: [normalizeProtocolError({ code: 'STATE_ACTION_UNSUPPORTED' }, legalAction)] });
}

function actGateError(request, current, legalAction) {
  // Terminal done/null + close repetido: sucesso já alcançado; deixar o
  // close idempotente emitir CLOSE_PASS em vez de envenenar o terminal
  // com STATE_STALE (modelo lia done e parava sem CLOSE_PASS).
  if (current.actor === 'done' && current.action === null && request?.action === 'close') return null;
  if (request?.revision !== current.revision) return normalizeProtocolError({ code: 'STATE_STALE' }, legalAction);
  if (!legalActionIds(current).includes(request?.action)) return normalizeProtocolError({ code: 'STATE_ACTION_ILLEGAL' }, legalAction);
  return null;
}

function payloadFieldError(current, actionId, field) {
  return buildProtocolPayload({ ...current, errors: [normalizeProtocolError({ code: 'INPUT_FIELD_INVALID', field }, actionId)] });
}

function briefEvidence(brief = {}) {
  // Só o que o modelo usa p/ decidir arquivos: discovery/intent/skeleton
  // duplicavam o brief em disco e eram reenviados a cada turno do histórico.
  const coverage = brief.coverage ?? {};
  return { excerptedPaths: coverage.excerptedPaths ?? [] };
}

// Pré-preenchida só oferta pré-validada: gate confiante + verifyContract na
// forma aceita. Fora do gate, apaga oferta velha de demanda anterior.
async function offerPrefilledDecision(paths, brief, demand) {
  const candidate = buildPrefilledDecision({ brief, demand });
  const prefilledPath = resolve(paths.runtimeDir, 'prefilled.json');
  if (candidate && !(await validateSubmitDecisionPayload(paths, candidate.decision))) {
    await writeFileAtomic(prefilledPath, `${JSON.stringify(candidate)}\n`, { repositoryRoot: paths.root });
    return { authorizedFiles: candidate.provenance.authorizedFiles };
  }
  removeSafePath(prefilledPath, { repositoryRoot: paths.root, throwOnUnsafe: false });
  return null;
}

async function actStart(paths, current, payload, start) {
  if (typeof payload?.demand !== 'string' || payload.demand.trim().length === 0) {
    return payloadFieldError(current, 'start', '/payload/demand');
  }
  try {
    const brief = await start(payload.demand);
    const offered = await offerPrefilledDecision(paths, brief, payload.demand);
    const next = observeEnvelope(paths);
    return buildProtocolPayload(
      { ...next, evidence: { brief: briefEvidence(brief), ...(offered ? { prefilled: offered } : {}) } },
      { code: 'BRIEF_READY' });
  } catch (error) {
    const raw = String(/** @type {any} */ (error)?.message ?? 'INTERNAL').split(':')[0] || 'INTERNAL';
    let code = 'INTERNAL';
    if (raw === 'input_too_large') code = 'INPUT_TOO_LARGE';
    else if (/^[A-Z][A-Z0-9_]+$/u.test(raw)) code = raw;
    return buildProtocolPayload({ ...current, errors: [normalizeProtocolError({ code }, 'start')] });
  }
}

function attestFieldRequired(high, value) { return high || value !== undefined; }
function isNonEmptyString(value) { return typeof value === 'string' && value.length > 0; }
function isReviewDigest(value) { return /^[0-9a-f]{64}$/iu.test(value ?? ''); }

function attestInvalidField(payload, context) {
  const high = context?.risk === 'high';
  const checks = [
    [payload?.verdict !== 'PASS', '/payload/verdict'],
    [attestFieldRequired(high, payload.reviewer) && !isNonEmptyString(payload.reviewer), '/payload/reviewer'],
    [attestFieldRequired(high, payload.reviewDigest) && !isReviewDigest(payload.reviewDigest), '/payload/reviewDigest'],
  ];
  return checks.find(([invalid]) => invalid)?.[1] ?? null;
}

function reviewFailureEnvelope(next, outcome, actionId) {
  const outcomeErrors = Array.isArray(outcome.errors) ? outcome.errors : [];
  return {
    ...next,
    errors: [normalizeProtocolError({
      code: outcome.code ?? 'REVIEW_REQUIRED',
      summary: outcome.summary ?? outcomeErrors[0] ?? null,
      fixHint: outcome.fixHint ?? outcomeErrors[0] ?? null,
      details: outcomeErrors,
    }, actionId)],
  };
}

async function actAttest(paths, current, payload, recordReview) {
  const actionId = current.action.id;
  const invalidField = attestInvalidField(payload, current.action.context);
  if (invalidField) return payloadFieldError(current, actionId, invalidField);
  const outcome = await recordReview({
    stage: current.action.context?.stage ?? (actionId === 'attest_review' ? 'S4.1' : 'S4.2'),
    verdict: payload.verdict,
    reviewerId: payload.reviewer ?? null,
    reviewDigest: payload.reviewDigest ?? null,
  });
  const next = observeEnvelope(paths);
  if (!outcome.ok) return buildProtocolPayload(reviewFailureEnvelope(next, outcome, actionId));
  return buildProtocolPayload(next, { code: 'REVIEW_RECORDED', stage: outcome.stage, verdict: outcome.verdict });
}

// Valida o payload num arquivo temporário único: decision.json existente só
// é sobrescrito depois que a decisão passa (rascunho não se perde em erro).
async function validateSubmitDecisionPayload(paths, payload) {
  const tempName = `decision-validate-${process.pid}-${randomUUID()}.json`;
  const tempPath = resolve(paths.runtimeDir, tempName);
  try {
    await writeFileAtomic(tempPath, `${JSON.stringify(payload)}\n`, { repositoryRoot: paths.root });
    const result = verifyContract({ repositoryRoot: paths.root, contractPath: tempPath });
    if (!result.ok) return applyOutcomeFromResult(result, '.harness/runtime/decision.json');
    const parsed = parseContractJson(JSON.stringify(payload));
    if (!parsed.ok) return applyParseFailureOutcome(parsed.diagnostics, '.harness/runtime/decision.json');
    return null;
  } finally {
    removeSafePath(tempPath, { repositoryRoot: paths.root, throwOnUnsafe: false });
  }
}

const GAP_EVIDENCE_PATTERN = /(UNKNOWN|INCOMPLETE|conflit|irrevers|risco|ambig|lacuna|n[ãa]o (?:define|especifica|consta|h[áa] regra)|sem (?:defini[çc][ãa]o|regra|especifica[çc][ãa]o)|ausente|undefined|not (?:defined|specified)|missing)/iu;

async function actAskUser(paths, current, request) {
  const questions = request.payload?.questions ?? [];
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    if (q.recommended >= q.options.length) return payloadFieldError(current, 'ask_user', `/payload/questions/${i}/recommended`);
    // Anti-preguiça: evidência deve citar lacuna não-descobrível.
    if (!GAP_EVIDENCE_PATTERN.test(q.evidence)) {
      return payloadFieldError(current, 'ask_user', `/payload/questions/${i}/evidence`);
    }
  }
  await writeFileAtomic(resolve(paths.runtimeDir, 'questions.json'),
    `${JSON.stringify({ trigger: request.payload.trigger, questions, answers: null })}\n`,
    { repositoryRoot: paths.root });
  return buildProtocolPayload(observeEnvelope(paths), { code: 'QUESTIONS_ASKED', count: questions.length });
}

async function actDeclareGap(paths, current, request) {
  const gaps = request.payload?.gaps ?? [];
  for (let i = 0; i < gaps.length; i += 1) {
    if (!GAP_EVIDENCE_PATTERN.test(gaps[i].evidence)) {
      return payloadFieldError(current, 'declare_gap', `/payload/gaps/${i}/evidence`);
    }
  }
  await writeFileAtomic(resolve(paths.runtimeDir, 'gaps.json'),
    `${JSON.stringify({ trigger: request.payload.trigger, context: request.payload.context ?? null, gaps })}\n`,
    { repositoryRoot: paths.root });
  return buildProtocolPayload(observeEnvelope(paths), { code: 'GAP_DECLARED', count: gaps.length, nextActor: 'question_agent' });
}

// Sem deriva: assumption/default/evidence são os declarados pelo implementador.
function formulatedQuestionBadField(q, gaps, seen) {
  const gap = gaps[q.gapIndex];
  if (!gap || seen.has(q.gapIndex)) return 'gapIndex';
  seen.add(q.gapIndex);
  const checks = [
    [q.assumption !== gap.assumption, 'assumption'],
    [q.default !== gap.default, 'default'],
    [q.evidence !== gap.evidence, 'evidence'],
    [q.challenge.trim().toLowerCase() === q.assumption.trim().toLowerCase(), 'challenge'],
    [!q.options.includes(q.default), 'options'],
    [q.recommended >= q.options.length, 'recommended'],
  ];
  return checks.find(([invalid]) => invalid)?.[1] ?? null;
}

function synthesizedFallbackQuestions(gaps) {
  return gaps.map((gap, gapIndex) => ({
    gapIndex, assumption: gap.assumption, default: gap.default, evidence: gap.evidence,
    challenge: 'Não executar até definição humana', consequence: gap.consequence,
    options: [gap.default, 'Não executar até definição humana'], recommended: 1,
    recommendedReason: 'Lacuna material sem definição; default seria invenção.',
  }));
}

function firstFormulatedBadField(questions, gaps) {
  const seen = new Set();
  for (let i = 0; i < questions.length; i += 1) {
    const bad = formulatedQuestionBadField(questions[i], gaps, seen);
    if (bad) return `/payload/questions/${i}/${bad}`;
  }
  return null;
}

// Agente vazio não trava: fallback determinístico da lacuna declarada.
function resolveFormulatedQuestions(payload, gapsState) {
  const questions = payload?.questions ?? [];
  if (gapsState && questions.length === 0 && payload.source === 'fallback') {
    return synthesizedFallbackQuestions(gapsState.gaps);
  }
  return questions;
}

async function actFormulateQuestions(paths, current, request) {
  const gapsState = readGapsState(paths);
  if (request.payload.source === 'fallback' && !isNonEmptyString(request.payload.fallbackReason)) {
    return payloadFieldError(current, 'formulate_questions', '/payload/fallbackReason');
  }
  const questions = resolveFormulatedQuestions(request.payload, gapsState);
  if (!gapsState || questions.length !== gapsState.gaps.length) {
    return payloadFieldError(current, 'formulate_questions', '/payload/questions');
  }
  const badField = firstFormulatedBadField(questions, gapsState.gaps);
  if (badField) return payloadFieldError(current, 'formulate_questions', badField);
  await writeFileAtomic(resolve(paths.runtimeDir, 'questions.json'),
    `${JSON.stringify({ trigger: gapsState.trigger, questions, answers: null, source: request.payload.source, fallbackReason: request.payload.fallbackReason ?? null, context: gapsState.context ?? null })}\n`,
    { repositoryRoot: paths.root });
  return buildProtocolPayload(observeEnvelope(paths),
    { code: 'QUESTIONS_FORMULATED', count: questions.length, source: request.payload.source });
}

async function actAnswerQuestions(paths, current, request) {
  const state = readQuestionsState(paths);
  const answers = request.payload?.answers ?? [];
  if (!state || answers.length !== state.questions.length) {
    return payloadFieldError(current, 'answer_questions', '/payload/answers');
  }
  for (let i = 0; i < answers.length; i += 1) {
    if (answers[i] !== null && answers[i] >= state.questions[i].options.length) {
      return payloadFieldError(current, 'answer_questions', `/payload/answers/${i}`);
    }
  }
  const answered = { ...state, answers };
  await writeFileAtomic(resolve(paths.runtimeDir, 'questions.json'),
    `${JSON.stringify(answered)}\n`, { repositoryRoot: paths.root });
  return buildProtocolPayload(observeEnvelope(paths),
    { code: 'QUESTIONS_ANSWERED', provenance: questionProvenance(answered) });
}

// accept/patch resolvem contra a pré-preenchida armazenada; forma completa
// continua valendo e é imposta aqui (schema sem required).
function resolveSubmitPayload(paths, current, payload) {
  const resolvedPrefill = resolvePrefilledPayload(payload, readPrefilled(paths));
  if (resolvedPrefill?.errorField) {
    return { errorEnvelope: buildProtocolPayload({ ...current, errors: [normalizeProtocolError(
      { code: resolvedPrefill.code ?? 'INPUT_FIELD_INVALID', field: resolvedPrefill.errorField }, 'submit_decision')] }) };
  }
  const basePayload = resolvedPrefill?.decision ?? payload;
  const missing = resolvedPrefill ? null
    : ['authorizedFiles', 'scope', 'scenarios'].find((key) => basePayload[key] === undefined);
  if (missing) return { errorEnvelope: payloadFieldError(current, 'submit_decision', `/payload/${missing}`) };
  return { resolvedPrefill, basePayload, errorEnvelope: null };
}

function withDemandContext(envelope, paths) {
  const demand = readDemand(paths);
  if (!demand || !envelope?.action) return envelope;
  return { ...envelope, action: { ...envelope.action, context: { ...(envelope.action.context ?? {}), demand } } };
}

async function actSubmitDecision(paths, current, request) {
  if (!isPlainObject(request.payload)) {
    return buildProtocolPayload({ ...current, errors: [normalizeProtocolError({ code: 'INPUT_PAYLOAD_REQUIRED', field: '/payload' }, 'submit_decision')] });
  }
  const { resolvedPrefill, basePayload, errorEnvelope } = resolveSubmitPayload(paths, current, request.payload);
  if (errorEnvelope) return withDemandContext(errorEnvelope, paths);
  const provenance = questionProvenance(readQuestionsState(paths));
  const payload = provenance.length > 0
    ? { ...basePayload, decisions: [...new Set([...(basePayload.decisions ?? []), ...provenance])] }
    : basePayload;
  const invalidOutcome = await validateSubmitDecisionPayload(paths, payload);
  if (invalidOutcome) {
    const next = observeEnvelope(paths);
    const diagnostics = invalidOutcome.diagnostics?.length ? invalidOutcome.diagnostics : [{ code: invalidOutcome.code }];
    return withDemandContext(buildProtocolPayload({ ...next, errors: diagnostics.map((d) => normalizeProtocolError(d, 'submit_decision')) }), paths);
  }
  await writeFileAtomic(resolve(paths.runtimeDir, 'decision.json'), `${JSON.stringify(payload)}\n`, { repositoryRoot: paths.root });
  const outcome = await executeApplyCommand(paths, ['--json'], { emit: false });
  const next = observeEnvelope(paths);
  if (!outcome.ok) {
    const diagnostics = outcome.diagnostics?.length ? outcome.diagnostics : [{ code: outcome.code }];
    return withDemandContext(buildProtocolPayload({ ...next, errors: diagnostics.map((d) => normalizeProtocolError(d, 'submit_decision')) }), paths);
  }
  removeSafePath(resolve(paths.runtimeDir, 'prefilled.json'), { repositoryRoot: paths.root, throwOnUnsafe: false });
  return buildProtocolPayload(next, { code: outcome.code, contractSemanticDigest: outcome.contractSemanticDigest, risk: outcome.risk,
    ...(resolvedPrefill ? { prefilled: { mode: resolvedPrefill.mode, patchedFields: resolvedPrefill.patchedFields } } : {}) });
}

function checkFailureErrors(outcome) {
  const failed = outcome.check?.results?.filter((step) => !step.ok) ?? [];
  if (failed.length === 0) {
    // Falha fora do check (ex.: CLOSE_STAGE_FAILED por arquivo autorizado
    // ainda inexistente) traz a causa em outcome.errors; sem projetá-la o
    // envelope era um código pelado e o modelo explorava no escuro.
    const outcomeErrors = Array.isArray(outcome.errors) ? outcome.errors : [];
    return [normalizeProtocolError({
      code: outcome.code ?? 'CHECK_FAILED',
      summary: outcome.summary ?? outcomeErrors[0],
      fixHint: outcome.fixHint ?? (outcome.code === 'CLOSE_STAGE_FAILED'
        ? 'Implemente os arquivos autorizados antes de close; arquivo :novo ainda inexistente não pode ser staged.'
        : undefined),
      details: outcome.details ?? outcomeErrors,
    }, 'close')];
  }
  return failed.map((step) => {
    const detail = (step.details ?? []).join('\n');
    const location = detail.match(/([\w./-]+\.[a-z]+):(\d+)/u);
    return normalizeProtocolError({
      code: step.code ?? 'CHECK_FAILED',
      field: location ? `${location[1]}:${location[2]}` : step.name,
      summary: step.summary, fixHint: step.fixHint, details: step.details,
    }, 'close');
  });
}

async function actClose(paths, close) {
  const outcome = await close();
  const next = observeEnvelope(paths);
  if (!outcome.ok) {
    // S4.2 pendente projeta attest_diff_review como próxima ação legal.
    if (next.action?.id === 'attest_diff_review') {
      return buildProtocolPayload(next, { code: outcome.code ?? 'DIFF_REVIEW_REQUIRED' });
    }
    return buildProtocolPayload({ ...next, errors: checkFailureErrors(outcome) });
  }
  // Terminal: CLOSE_PASS projeta done, sem exigir novo observe nem commit.
  return buildProtocolPayload(
    { ...next, state: 'READY_TO_COMMIT', actor: 'done', action: null, errors: [] },
    { code: outcome.code, authorizedPaths: outcome.authorizedPaths },
  );
}

const HANDOFF_DEFAULT_THRESHOLD_BYTES = 120_000;
const HANDOFF_MAX_BYTES = 32_768;
const HANDOFF_FULL_FILE_MAX_BYTES = 16_384;

/** @param {{ contextBytes?: number | null, thresholdBytes?: number }} [options] */
export function decideHandoff({ contextBytes = null, thresholdBytes = HANDOFF_DEFAULT_THRESHOLD_BYTES } = {}) {
  if (contextBytes === null || !Number.isSafeInteger(contextBytes) || contextBytes <= thresholdBytes) return 'same_session';
  return 'handoff';
}

const HANDOFF_CONTRACT_MAX_BYTES = 24_576;
const HANDOFF_TAIL_RESERVE_BYTES = 1_024;
const HANDOFF_SIGNATURE_MAX_LINES = 80;
const HANDOFF_SIGNATURE_LINE_MAX_CHARS = 240;
const HANDOFF_SIGNATURE_MAX_BYTES = 8_192;

function signatureLines(text) {
  const lines = [];
  let bytes = 0;
  for (const rawLine of text.split('\n')) {
    if (!/^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var)\b/u.test(rawLine)) continue;
    const line = rawLine.length > HANDOFF_SIGNATURE_LINE_MAX_CHARS
      ? `${rawLine.slice(0, HANDOFF_SIGNATURE_LINE_MAX_CHARS)}…`
      : rawLine;
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (lines.length >= HANDOFF_SIGNATURE_MAX_LINES || bytes + lineBytes > HANDOFF_SIGNATURE_MAX_BYTES) break;
    lines.push(line);
    bytes += lineBytes;
  }
  return lines.join('\n');
}

function truncateUtf8Bytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const sliced = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  return sliced.endsWith('\uFFFD') ? sliced.slice(0, -1) : sliced;
}

function cappedContractText(contractText) {
  const text = (contractText ?? '').trim();
  if (Buffer.byteLength(text, 'utf8') <= HANDOFF_CONTRACT_MAX_BYTES) return text;
  const marker = '\n\n[contrato truncado pelo teto do handoff; leia .harness/runtime/contract.md diretamente]';
  const budget = HANDOFF_CONTRACT_MAX_BYTES - Buffer.byteLength(marker, 'utf8');
  return `${truncateUtf8Bytes(text, budget)}${marker}`;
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

function formatHandoffTail(omittedPaths) {
  const closing = ['', `Fechamento: ${aegisCommand} close`, ''];
  if (omittedPaths.length === 0) return closing;
  const shown = omittedPaths.slice(0, 10).join(', ');
  const extra = omittedPaths.length > 10 ? ` (+${omittedPaths.length - 10})` : '';
  const line = truncateUtf8Bytes(
    `\nArquivos omitidos pelo teto do handoff (${omittedPaths.length}): ${shown}${extra}`,
    HANDOFF_TAIL_RESERVE_BYTES - Buffer.byteLength(closing.join('\n'), 'utf8') - 1,
  );
  return [line, ...closing];
}

export function buildAdaptiveHandoff({ repositoryRoot, contractPath }) {
  const result = verifyContract({ repositoryRoot, contractPath });
  if (!result.ok) return { ok: false, result, markdown: null, includedPaths: [], omittedPaths: [] };
  const sections = [
    '# Handoff adaptativo',
    '',
    `Contrato ativo: risco=${result.risk} digest=${String(result.contractSemanticDigest ?? '').slice(0, 12)}`,
    'Continue na nova sessão a partir da demanda, deste contrato e dos arquivos autorizados abaixo.',
    '',
    '## Demanda',
    '',
    readDemand({ root: repositoryRoot, briefMetaPath: resolve(repositoryRoot, '.harness/runtime/brief-meta.json') }) ?? '(demanda não registrada)',
    '',
    '## Contrato',
    '',
    cappedContractText(result.contractText),
    '',
    '## Arquivos autorizados',
  ];
  const includedPaths = [];
  const omittedPaths = [];
  // Cauda (omitidos + fechamento) reservada antes dos arquivos: o teto
  // vale para o markdown final inteiro, não só para as seções de arquivo.
  let bytes = Buffer.byteLength(sections.join('\n'), 'utf8') + HANDOFF_TAIL_RESERVE_BYTES;
  for (const relPath of result.authorizedPaths ?? []) {
    const body = handoffFileBody(repositoryRoot, relPath);
    const section = `\n### ${relPath}\n\n${body}\n`;
    const sectionBytes = Buffer.byteLength(section, 'utf8') + 1;
    if (bytes + sectionBytes > HANDOFF_MAX_BYTES) {
      omittedPaths.push(relPath);
      continue;
    }
    sections.push(section);
    bytes += sectionBytes;
    includedPaths.push(relPath);
  }
  const markdown = [...sections, ...formatHandoffTail(omittedPaths)].join('\n');
  if (Buffer.byteLength(markdown, 'utf8') > HANDOFF_MAX_BYTES) {
    throw new Error('handoff_cap_exceeded');
  }
  return { ok: true, result, markdown, includedPaths, omittedPaths };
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
