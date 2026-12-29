// Schema, hashing canônico, pareamento determinístico, persistência JSONL
// e agregação diagnóstica dos benchmarks de fluxo (Atual × Sem Aegis).
// Sem dependência de rede ou modelo; zero gasto live.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const LEDGER_SCHEMA = 'aegis.flow_ledger.v1';
export const TASK_MANIFEST_SCHEMA = 'aegis.flow_tasks.v1';
export const DIAGNOSTIC_ARMS = Object.freeze(['current', 'no_aegis']);
export const DEFAULT_MAX_WALL_MS = 20 * 60 * 1000;
export const DEFAULT_SCREENING_MIN_PAIRS = 6;
export const DEFAULT_CONFIRM_MIN_PAIRS = 12;
export const DEFAULT_MIN_LEVERAGE_PCT = 0.15;

export const VALID_ABORT_REASONS = new Set([
  null,
  'WALL_TIME_CAP',
  'USD_CAP_PREFLIGHT',
  'USD_CAP_MIDRUN',
  'RUNNER_ERROR',
  'SETUP_ERROR',
]);

export const VALID_USD_SOURCES = new Set([
  'runner_event',
  'sqlite_db',
  'pricing_table',
  'mock',
  'unavailable',
]);

function isFiniteNonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function isSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
}

/** Serialização determinística (chaves ordenadas) para hashes reprodutíveis. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** Calcula o hash imutável da especificação congelada de uma tarefa. */
export function hashTaskSpec(task, { baseCommit = null, holdoutDigest = null } = {}) {
  if (!task || typeof task !== 'object') throw new Error('invalid_task_spec');
  if (typeof task.id !== 'string' || task.id.trim().length === 0) throw new Error('missing_task_id');
  if (typeof task.demand !== 'string' || task.demand.trim().length === 0) throw new Error(`missing_task_demand:${task.id}`);
  const canonical = {
    id: task.id.trim(),
    demand: task.demand,
    repoPath: task.repoPath ?? null,
    baseRef: task.baseRef ?? 'HEAD',
    baseCommit: baseCommit ?? null,
    seed: task.seed ?? null,
    holdoutCommand: task.holdoutCommand ?? null,
    holdoutFile: task.holdoutFile ?? null,
    holdoutDigest: holdoutDigest ?? null,
    productTestCommand: task.productTestCommand ?? null,
  };
  return sha256Hex(canonicalJson(canonical));
}

export function validateTaskManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('invalid_manifest:not_object');
  if (manifest.schema !== TASK_MANIFEST_SCHEMA) {
    throw new Error(`invalid_manifest_schema:${String(manifest.schema)}`);
  }
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    throw new Error('invalid_manifest:empty_tasks');
  }
  const seen = new Set();
  for (const task of manifest.tasks) {
    if (!task || typeof task !== 'object') throw new Error('invalid_manifest:task_not_object');
    if (typeof task.id !== 'string' || task.id.trim().length === 0) throw new Error('invalid_manifest:missing_task_id');
    if (seen.has(task.id)) throw new Error(`invalid_manifest:duplicate_task_id:${task.id}`);
    seen.add(task.id);
    if (typeof task.demand !== 'string' || task.demand.trim().length === 0) {
      throw new Error(`invalid_manifest:missing_demand:${task.id}`);
    }
    const hasRepo = typeof task.repoPath === 'string' && task.repoPath.trim().length > 0;
    const hasSeed = task.seed && typeof task.seed === 'object' && Object.keys(task.seed).length > 0;
    if (!hasRepo && !hasSeed) throw new Error(`invalid_manifest:missing_repo_or_seed:${task.id}`);
    const hasHoldoutCmd = Array.isArray(task.holdoutCommand) && task.holdoutCommand.length > 0;
    const hasHoldoutFile = typeof task.holdoutFile === 'string' && task.holdoutFile.trim().length > 0;
    if (!hasHoldoutCmd && !hasHoldoutFile) throw new Error(`invalid_manifest:missing_holdout:${task.id}`);
  }
  return manifest;
}

export function hashManifest(manifest) {
  validateTaskManifest(manifest);
  return sha256Hex(canonicalJson(manifest));
}

/**
 * Gera agenda pareada com ordem randomizada determinística por seed (via SHA-256, sem Math.random).
 * Para cada tarefa, os dois braços formam um par (`pair_id`) e alternam ordem de forma reproduzível.
 */
export function buildPairedSchedule(tasks, { seed = 'aegis-diag-v1', arms = DIAGNOSTIC_ARMS } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('schedule_empty_tasks');
  if (!Array.isArray(arms) || arms.length === 0) throw new Error('schedule_empty_arms');
  const uniqueArms = [...new Set(arms)];
  for (const arm of uniqueArms) {
    if (!DIAGNOSTIC_ARMS.includes(arm)) throw new Error(`unsupported_arm:${arm}`);
  }
  const schedule = [];
  for (let idx = 0; idx < tasks.length; idx += 1) {
    const task = tasks[idx];
    const digest = createHash('sha256').update(`${seed}:${task.id}:${idx}`, 'utf8').digest();
    const flip = (digest[0] & 1) === 1;
    const orderedArms = uniqueArms.length === 2 && flip ? [uniqueArms[1], uniqueArms[0]] : [...uniqueArms];
    const pairOrder = orderedArms.join('->');
    const pairId = `${task.id}::${seed}`;
    for (let armIndex = 0; armIndex < orderedArms.length; armIndex += 1) {
      schedule.push({
        task,
        task_id: task.id,
        arm: orderedArms[armIndex],
        pair_id: pairId,
        pair_order: pairOrder,
        arm_index: armIndex,
        seed,
      });
    }
  }
  return schedule;
}

export function emptyPhaseBreakdown() {
  return {
    pre_seal_usd: 0,
    post_seal_usd: 0,
    pre_seal_turns: 0,
    post_seal_turns: 0,
    pre_seal_wall_ms: 0,
    post_seal_wall_ms: 0,
  };
}

export function roundUsd(value) {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(8));
}

/** Valida um registro do ledger JSONL (fail-closed contra campos ausentes, NaN ou valores fora do domínio). */
export function validateLedgerRecord(record) {
  const errors = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return ['record_not_object'];
  }
  if (record.schema !== LEDGER_SCHEMA) errors.push(`invalid_schema:${String(record.schema)}`);
  for (const key of ['run_id', 'batch_id', 'timestamp', 'seed', 'pair_id', 'pair_order', 'task_id', 'runner']) {
    if (typeof record[key] !== 'string' || record[key].trim().length === 0) errors.push(`missing_${key}`);
  }
  if (!isSha256Hex(record.task_hash)) errors.push('invalid_task_hash');
  if (!isSha256Hex(record.manifest_hash)) errors.push('invalid_manifest_hash');
  if (!DIAGNOSTIC_ARMS.includes(record.arm)) errors.push(`invalid_arm:${String(record.arm)}`);
  if (!isNonNegInt(record.arm_index)) errors.push('invalid_arm_index');
  if (typeof record.holdout !== 'boolean') errors.push('invalid_holdout');
  if (record.arm === 'current' && typeof record.close !== 'boolean') errors.push('invalid_close_current');
  if (record.arm === 'no_aegis' && record.close !== null && typeof record.close !== 'boolean') errors.push('invalid_close_no_aegis');
  if (typeof record.false_green !== 'boolean') errors.push('invalid_false_green');
  for (const intKey of [
    'llm_turns', 'tool_calls', 'wall_ms', 'files_touched_count',
    'input_fresh', 'input_cached', 'input_cache_write', 'output', 'reasoning',
    'input_field_invalid',
  ]) {
    if (!isNonNegInt(record[intKey])) errors.push(`invalid_${intKey}`);
  }
  if (!isFiniteNonNegNumber(record.usd_real)) errors.push('invalid_usd_real');
  if (!VALID_USD_SOURCES.has(record.usd_source)) errors.push(`invalid_usd_source:${String(record.usd_source)}`);
  if (!Array.isArray(record.files_touched) || record.files_touched.some((f) => typeof f !== 'string')) {
    errors.push('invalid_files_touched');
  } else if (record.files_touched.length !== record.files_touched_count) {
    errors.push('files_touched_count_mismatch');
  }
  if (!VALID_ABORT_REASONS.has(record.abort_reason)) errors.push(`invalid_abort_reason:${String(record.abort_reason)}`);
  if (!record.gate_errors_by_code || typeof record.gate_errors_by_code !== 'object' || Array.isArray(record.gate_errors_by_code)) {
    errors.push('invalid_gate_errors_by_code');
  }
  if (record.turn_log !== undefined && !Array.isArray(record.turn_log)) errors.push('invalid_turn_log');
  const pb = record.phase_breakdown;
  if (!pb || typeof pb !== 'object') {
    errors.push('missing_phase_breakdown');
  } else {
    for (const k of ['pre_seal_usd', 'post_seal_usd']) {
      if (!isFiniteNonNegNumber(pb[k])) errors.push(`invalid_phase_${k}`);
    }
    for (const k of ['pre_seal_turns', 'post_seal_turns', 'pre_seal_wall_ms', 'post_seal_wall_ms']) {
      if (!isNonNegInt(pb[k])) errors.push(`invalid_phase_${k}`);
    }
  }
  return errors;
}

export function buildLedgerRecord(input) {
  const filesTouched = Array.isArray(input.files_touched)
    ? [...new Set(input.files_touched.map(String))].sort()
    : [];
  const pb = input.phase_breakdown ?? emptyPhaseBreakdown();
  const record = {
    schema: LEDGER_SCHEMA,
    run_id: input.run_id,
    batch_id: input.batch_id,
    timestamp: input.timestamp,
    seed: input.seed,
    pair_id: input.pair_id,
    pair_order: input.pair_order,
    arm_index: input.arm_index,
    task_id: input.task_id,
    task_hash: input.task_hash,
    manifest_hash: input.manifest_hash,
    arm: input.arm,
    runner: input.runner,
    model: input.model ?? null,
    holdout: Boolean(input.holdout),
    holdout_detail: input.holdout_detail ?? { passed: 0, failed: 0, total: 0, exit_code: null, wall_ms: 0 },
    close: input.arm === 'current' ? Boolean(input.close) : (input.close ?? null),
    close_detail: input.close_detail ?? { state: null, seal_performed: false, staged_count: 0 },
    false_green: Boolean(input.false_green),
    llm_turns: Math.trunc(input.llm_turns ?? 0),
    tool_calls: Math.trunc(input.tool_calls ?? 0),
    wall_ms: Math.trunc(input.wall_ms ?? 0),
    files_touched: filesTouched,
    files_touched_count: filesTouched.length,
    input_fresh: Math.trunc(input.input_fresh ?? 0),
    input_cached: Math.trunc(input.input_cached ?? 0),
    input_cache_write: Math.trunc(input.input_cache_write ?? 0),
    output: Math.trunc(input.output ?? 0),
    reasoning: Math.trunc(input.reasoning ?? 0),
    usd_real: roundUsd(input.usd_real ?? 0),
    usd_source: input.usd_source ?? 'unavailable',
    input_field_invalid: Math.trunc(input.input_field_invalid ?? 0),
    gate_errors_by_code: input.gate_errors_by_code ?? {},
    abort_reason: input.abort_reason ?? null,
    provider_error: typeof input.provider_error === 'string' && input.provider_error ? input.provider_error.slice(0, 2000) : null,
    phase_breakdown: {
      pre_seal_usd: roundUsd(pb.pre_seal_usd ?? 0),
      post_seal_usd: roundUsd(pb.post_seal_usd ?? 0),
      pre_seal_turns: Math.trunc(pb.pre_seal_turns ?? 0),
      post_seal_turns: Math.trunc(pb.post_seal_turns ?? 0),
      pre_seal_wall_ms: Math.trunc(pb.pre_seal_wall_ms ?? 0),
      post_seal_wall_ms: Math.trunc(pb.post_seal_wall_ms ?? 0),
    },
    turn_log: Array.isArray(input.turn_log) ? input.turn_log : [],
    allowance_usd: isFiniteNonNegNumber(input.allowance_usd) ? roundUsd(input.allowance_usd) : null,
    list_cost_usd: isFiniteNonNegNumber(input.list_cost_usd) ? roundUsd(input.list_cost_usd) : null,
    cash_cost_usd: isFiniteNonNegNumber(input.cash_cost_usd) ? roundUsd(input.cash_cost_usd) : null,
    billing_source: typeof input.billing_source === 'string' ? input.billing_source : null,
    aegis_head_sha: input.aegis_head_sha ?? null,
  };
  const errors = validateLedgerRecord(record);
  if (errors.length > 0) throw new Error(`invalid_ledger_record:${errors.join(',')}`);
  return record;
}

export function appendLedgerRecord(ledgerPath, record) {
  const errors = validateLedgerRecord(record);
  if (errors.length > 0) throw new Error(`invalid_ledger_record:${errors.join(',')}`);
  mkdirSync(dirname(ledgerPath), { recursive: true });
  appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, 'utf8');
}

export function readLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) return [];
  const raw = readFileSync(ledgerPath, 'utf8');
  const records = [];
  const lines = raw.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`ledger_corrupt_json:line_${i + 1}`);
    }
    const errors = validateLedgerRecord(parsed);
    if (errors.length > 0) throw new Error(`ledger_invalid_line_${i + 1}:${errors.join(',')}`);
    records.push(parsed);
  }
  return records;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function summarizeArm(records) {
  const completed = records.filter((r) => r.abort_reason === null);
  const aborts = {};
  for (const r of records) {
    if (r.abort_reason) aborts[r.abort_reason] = (aborts[r.abort_reason] ?? 0) + 1;
  }
  const usdValues = records.map((r) => r.usd_real);
  const completedUsd = completed.map((r) => r.usd_real);
  const turns = completed.map((r) => r.llm_turns);
  const walls = completed.map((r) => r.wall_ms);
  const totalUsd = roundUsd(usdValues.reduce((s, v) => s + v, 0));
  const preSealUsd = roundUsd(records.reduce((s, r) => s + r.phase_breakdown.pre_seal_usd, 0));
  const postSealUsd = roundUsd(records.reduce((s, r) => s + r.phase_breakdown.post_seal_usd, 0));
  const closeEligible = records.filter((r) => typeof r.close === 'boolean');
  const closePassed = closeEligible.filter((r) => r.close).length;
  return {
    runs: records.length,
    completed: completed.length,
    aborted: records.length - completed.length,
    aborts_by_reason: aborts,
    holdout_pass: records.filter((r) => r.holdout).length,
    holdout_rate: records.length > 0 ? Number((records.filter((r) => r.holdout).length / records.length).toFixed(4)) : null,
    close_pass: closeEligible.length > 0 ? closePassed : null,
    close_rate: closeEligible.length > 0 ? Number((closePassed / closeEligible.length).toFixed(4)) : null,
    false_green: records.filter((r) => r.false_green).length,
    false_green_rate: records.length > 0 ? Number((records.filter((r) => r.false_green).length / records.length).toFixed(4)) : null,
    total_usd: totalUsd,
    mean_usd_completed: completedUsd.length > 0 ? roundUsd(mean(completedUsd)) : null,
    median_usd_completed: completedUsd.length > 0 ? roundUsd(median(completedUsd)) : null,
    pre_seal_usd: preSealUsd,
    post_seal_usd: postSealUsd,
    pre_seal_usd_share: totalUsd > 0 ? Number((preSealUsd / totalUsd).toFixed(4)) : null,
    tokens: {
      input_fresh: records.reduce((s, r) => s + r.input_fresh, 0),
      input_cached: records.reduce((s, r) => s + r.input_cached, 0),
      input_cache_write: records.reduce((s, r) => s + r.input_cache_write, 0),
      output: records.reduce((s, r) => s + r.output, 0),
      reasoning: records.reduce((s, r) => s + r.reasoning, 0),
    },
    mean_llm_turns: turns.length > 0 ? Number(mean(turns).toFixed(2)) : null,
    mean_wall_ms: walls.length > 0 ? Math.round(mean(walls)) : null,
    input_field_invalid_total: records.reduce((s, r) => s + r.input_field_invalid, 0),
  };
}

/**
 * Resume o ledger com estatísticas por braço e comparação pareada Atual × Sem Aegis.
 * Nunca declara prova estatística abaixo de `confirmMinPairs`.
 */
export function summarizeLedger(records, {
  screeningMinPairs = DEFAULT_SCREENING_MIN_PAIRS,
  confirmMinPairs = DEFAULT_CONFIRM_MIN_PAIRS,
  minLeveragePct = DEFAULT_MIN_LEVERAGE_PCT,
} = {}) {
  const byArm = {
    current: summarizeArm(records.filter((r) => r.arm === 'current')),
    no_aegis: summarizeArm(records.filter((r) => r.arm === 'no_aegis')),
  };

  const pairsMap = new Map();
  for (const r of records) {
    if (!pairsMap.has(r.pair_id)) pairsMap.set(r.pair_id, {});
    pairsMap.get(r.pair_id)[r.arm] = r;
  }

  const completedPairs = [];
  for (const [pairId, entry] of pairsMap.entries()) {
    if (entry.current && entry.no_aegis && entry.current.abort_reason === null && entry.no_aegis.abort_reason === null) {
      const ratio = entry.no_aegis.usd_real > 0 ? entry.current.usd_real / entry.no_aegis.usd_real : null;
      completedPairs.push({
        pair_id: pairId,
        task_id: entry.current.task_id,
        current_usd: entry.current.usd_real,
        no_aegis_usd: entry.no_aegis.usd_real,
        delta_usd: roundUsd(entry.current.usd_real - entry.no_aegis.usd_real),
        ratio: ratio !== null ? Number(ratio.toFixed(4)) : null,
        current_holdout: entry.current.holdout,
        no_aegis_holdout: entry.no_aegis.holdout,
        current_close: entry.current.close,
        current_false_green: entry.current.false_green,
        no_aegis_false_green: entry.no_aegis.false_green,
      });
    }
  }

  const sumCurrentUsd = roundUsd(completedPairs.reduce((s, p) => s + p.current_usd, 0));
  const sumNoAegisUsd = roundUsd(completedPairs.reduce((s, p) => s + p.no_aegis_usd, 0));
  const aggregateRatio = sumNoAegisUsd > 0 ? Number((sumCurrentUsd / sumNoAegisUsd).toFixed(4)) : null;
  const overheadPct = sumCurrentUsd > 0 && sumNoAegisUsd >= 0
    ? Number(((sumCurrentUsd - sumNoAegisUsd) / sumCurrentUsd).toFixed(4))
    : null;
  const perPairRatios = completedPairs.map((p) => p.ratio).filter((v) => v !== null);
  const preSealShare = byArm.current.pre_seal_usd_share;
  const has15PctOverhead = overheadPct !== null && overheadPct >= minLeveragePct;
  const has15PctPreSeal = preSealShare !== null && preSealShare >= minLeveragePct;

  let status = 'INSUFFICIENT_DATA';
  let note = 'Nenhum par completo (current × no_aegis) registrado.';
  if (completedPairs.length > 0 && completedPairs.length < screeningMinPairs) {
    status = 'INSUFFICIENT_DATA';
    note = `Apenas ${completedPairs.length} par(es) completo(s) (< ${screeningMinPairs} mínimos para triagem).`;
  } else if (completedPairs.length >= screeningMinPairs && completedPairs.length < confirmMinPairs) {
    status = 'SCREENING_ONLY';
    note = (has15PctOverhead || has15PctPreSeal)
      ? `Triagem (n=${completedPairs.length} < ${confirmMinPairs}): sinal candidato >= ${(minLeveragePct * 100).toFixed(0)}% USD; não é prova, apenas autoriza confirmação.`
      : `Triagem (n=${completedPairs.length} < ${confirmMinPairs}): sem sinal claro de >= ${(minLeveragePct * 100).toFixed(0)}% USD.`;
  } else if (completedPairs.length >= confirmMinPairs) {
    if (has15PctOverhead || has15PctPreSeal) {
      status = 'DIAGNOSTIC_LEVER_FOUND';
      note = `n=${completedPairs.length} pares completos: existe parcela >= ${(minLeveragePct * 100).toFixed(0)}% USD mensurável para testar 1 variável isolada.`;
    } else if (aggregateRatio !== null) {
      status = 'NO_15PCT_LEVER';
      note = `n=${completedPairs.length} pares completos: overhead e pré-selo abaixo de ${(minLeveragePct * 100).toFixed(0)}% USD; otimização de envelope tem alavanca limitada.`;
    } else {
      status = 'INCONCLUSIVE';
      note = `n=${completedPairs.length} pares completos, mas sem custo USD comparável (usd_real = 0).`;
    }
  }

  return {
    schema: 'aegis.flow_summary.v1',
    total_records: records.length,
    total_usd_all_runs: roundUsd(records.reduce((s, r) => s + r.usd_real, 0)),
    by_arm: byArm,
    paired: {
      completed_pairs: completedPairs.length,
      sum_current_usd: sumCurrentUsd,
      sum_no_aegis_usd: sumNoAegisUsd,
      aggregate_usd_ratio: aggregateRatio,
      current_overhead_share: overheadPct,
      median_pair_ratio: perPairRatios.length > 0 ? Number(median(perPairRatios).toFixed(4)) : null,
      pairs: completedPairs,
    },
    diagnostic: {
      status,
      min_leverage_pct: minLeveragePct,
      screening_min_pairs: screeningMinPairs,
      confirm_min_pairs: confirmMinPairs,
      has_15pct_overhead: has15PctOverhead,
      has_15pct_pre_seal: has15PctPreSeal,
      note,
    },
  };
}

export function formatSummaryMarkdown(summary) {
  const c = summary.by_arm.current;
  const n = summary.by_arm.no_aegis;
  const p = summary.paired;
  const d = summary.diagnostic;
  const fmtPct = (v) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const fmtUsd = (v) => (v === null ? 'n/a' : `$${v.toFixed(4)}`);
  const lines = [
    '# Diagnóstico Flow — Atual × Sem Aegis',
    '',
    `- Status: **${d.status}** — ${d.note}`,
    `- Registros: ${summary.total_records} | Pares completos: ${p.completed_pairs} | Gasto total: ${fmtUsd(summary.total_usd_all_runs)}`,
    `- Razão pareada USD (current / no_aegis): **${p.aggregate_usd_ratio ?? 'n/a'}** | Mediana por par: **${p.median_pair_ratio ?? 'n/a'}** | Parcela pré-selo (current): **${fmtPct(c.pre_seal_usd_share)}**`,
    '',
    '| Braço | Runs (ok/abort) | Holdout | Close | False-green | USD total | USD médio (ok) | Turnos | INPUT_FIELD_INVALID |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    `| current | ${c.completed}/${c.aborted} | ${c.holdout_pass}/${c.runs} (${fmtPct(c.holdout_rate)}) | ${c.close_pass ?? 'n/a'}/${c.runs} (${fmtPct(c.close_rate)}) | ${c.false_green} (${fmtPct(c.false_green_rate)}) | ${fmtUsd(c.total_usd)} | ${fmtUsd(c.mean_usd_completed)} | ${c.mean_llm_turns ?? 'n/a'} | ${c.input_field_invalid_total} |`,
    `| no_aegis | ${n.completed}/${n.aborted} | ${n.holdout_pass}/${n.runs} (${fmtPct(n.holdout_rate)}) | n/a | ${n.false_green} (${fmtPct(n.false_green_rate)}) | ${fmtUsd(n.total_usd)} | ${fmtUsd(n.mean_usd_completed)} | ${n.mean_llm_turns ?? 'n/a'} | ${n.input_field_invalid_total} |`,
    '',
    '## Quebra de tokens (acumulado)',
    '',
    `- current: fresh=${c.tokens.input_fresh}, cached=${c.tokens.input_cached}, cache_write=${c.tokens.input_cache_write}, output=${c.tokens.output}, reasoning=${c.tokens.reasoning}`,
    `- no_aegis: fresh=${n.tokens.input_fresh}, cached=${n.tokens.input_cached}, cache_write=${n.tokens.input_cache_write}, output=${n.tokens.output}, reasoning=${n.tokens.reasoning}`,
    `- current fases USD: pre_seal=${fmtUsd(c.pre_seal_usd)} (${fmtPct(c.pre_seal_usd_share)}), post_seal=${fmtUsd(c.post_seal_usd)}`,
  ];
  return `${lines.join('\n')}\n`;
}
