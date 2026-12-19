import { resolve } from 'node:path';
import process from 'node:process';
import { parseApplyArgs, parseJsonOnlyArgs } from './cli_args.mjs';
import { aegisCommand } from './command_name.mjs';
import { parseContractJson } from './contract_json.mjs';
import { buildVerifyContractOutcome, verifyContractMarkdown } from './contract_verifier.mjs';
import { emitGateFailure } from './gate_event.mjs';
import { CONTRACT_SEMANTICS_SCHEMA } from './protocol_manifest.mjs';
import { defaultMaxSafeReadBytes, readSafeUtf8Text } from './safe_fs.mjs';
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
  return { schema: CONTRACT_SEMANTICS_SCHEMA, path: '.harness/runtime/decision.json' };
}

function buildDecisionSchemaGuide() {
  return {
    template: {
      schema: CONTRACT_SEMANTICS_SCHEMA,
      scope: ['<escopo objetivo>'],
      authorizedFiles: [{ path: 'src/<arquivo>', isNew: false }],
      outOfScope: ['<fora do escopo>'],
      decisions: ['<decisão>'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: '<título>', given: '<dado>', when: '<quando>', then: '<então>' },
        { id: 'AC-2', title: '<título>', given: '<dado>', when: '<quando>', then: '<então>' },
      ],
    },
    rules: [
      'Use somente as chaves deste template; campos desconhecidos ou derivados são rejeitados.',
      'authorizedFiles: itens apenas com path (string) e isNew (booleano opcional); sem campos extras.',
      'scenarios: ao menos 2 itens, cada um com exatamente id (AC-N único), title, given, when e then; strings de uma linha e sem campos extras.',
      'risk: "normal" ou "high" (opcional; padrão normal).',
      'scope, outOfScope e decisions são listas de strings; decisions não pode conter linha de risco.',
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
    const riskLabel = outcome.risk === 'high' ? 'alto' : 'normal';
    process.stdout.write(`[AEGIS][APPLY] PASS (${outcome.scenarioCount} cenários, risco ${riskLabel}, digest ${String(outcome.contractSemanticDigest ?? '').slice(0, 12)}) · ${outcome.decisionPath} -> contract.json + contract.md\n`);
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

function buildAppliedSuccessOutcome(result, decisionRel) {
  return {
    schema: 'aegis.apply.v1',
    ok: true,
    code: 'CONTRACT_APPLIED',
    fixHint: null,
    errors: [],
    diagnostics: [],
    warnings: result.warnings ?? [],
    authorizedPaths: result.authorizedPaths ?? [],
    scenarioCount: result.scenarioCount ?? 0,
    risk: result.risk ?? null,
    declaredRisk: result.declaredRisk ?? null,
    inferredRisk: result.inferredRisk ?? null,
    riskSignals: result.riskSignals ?? [],
    contractSemanticDigest: result.contractSemanticDigest ?? null,
    contractJsonPath: '.harness/runtime/contract.json',
    contractMarkdownPath: '.harness/runtime/contract.md',
    decisionPath: decisionRel,
  };
}

async function writeAppliedContract(paths, data, result) {
  await writeFileAtomic(paths.contractJsonPath, `${JSON.stringify(data, null, 2)}\n`, { repositoryRoot: paths.root });
  await writeFileAtomic(paths.contractMdPath, result.contractText ?? '', { repositoryRoot: paths.root });
}

export async function executeApplyCommand(paths, args) {
  const { emitJson, rawPath } = parseApplyArgs(args);
  const decision = resolveDecisionTarget(paths, rawPath);
  const read = readSafeUtf8Text(decision.abs, { repositoryRoot: paths.root, maxBytes: defaultMaxSafeReadBytes });
  if (read.status !== 'OK' || typeof read.text !== 'string') {
    emitApplyOutcome(applyReadFailureOutcome(decision.rel, read.status), emitJson);
    return;
  }
  const result = verifyContractMarkdown({ repositoryRoot: paths.root, contractPath: decision.abs });
  if (!result.ok) {
    emitApplyOutcome(applyOutcomeFromResult(result, decision.rel), emitJson);
    return;
  }
  const parsed = parseContractJson(read.text);
  if (!parsed.ok) {
    emitApplyOutcome(applyParseFailureOutcome(parsed.diagnostics, decision.rel), emitJson);
    return;
  }
  await writeAppliedContract(paths, parsed.data, result);
  emitApplyOutcome(buildAppliedSuccessOutcome(result, decision.rel), emitJson);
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
