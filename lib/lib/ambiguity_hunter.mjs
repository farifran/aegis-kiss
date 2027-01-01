import process from 'node:process';

// Ambiguity hunter (2026-12-30), opt-in pre-seal subagent, fail-open.
// Forensic finding: hard-02 false-green was an unwritten rule ("array
// ordenado" without defining order) that syntax/probe gate cannot bar.
// The hunter reads demand+draft before seal and asks at most 2 closed (3 opt-in complex)
// ask_user questions about material ambiguity only; silence otherwise.
// Model call is injected by the host. Default hunter model is
// beam-contributor (free Go) ONLY when the implementing robot is not
// beam — same model shares the blind spot (measured 2026-12-30).
// TRAINING WARNING: beam/iceman free providers train on request data
// (training:true, zdr:false): synthetic or non-sensitive demands only,
// never personal code/data. Any hunter failure (throw, empty, invalid
// JSON) fails OPEN with a ledger record: the seal is never blocked by
// the hunter, so it cannot become a toll.
// Post-model filter (human-sealed): before ask_user we drop INVALID
// questions (empty question text, or fewer than 2 distinct options
// after trim+lowercase+accent-strip) and DUPLICATES (same normalized
// question text OR same normalized option set as an earlier kept
// question — FIRST occurrence wins; repeated options inside one
// question collapse to the first raw form). Ledger gains droppedCount
// (invalid+duplicates); if every question drops, status stays silent
// with questionCount 0. Dropping can only reduce asks, never block the
// seal: fail-open untouched, max 2 questions (3 opt-in), silence when nothing
// material survives.
export const HUNTER_MAX_QUESTIONS = 2;
// Complex-demand opt-in ceiling (measured prio3 capable gain 2026-12-31);
// default stays 2. Host opts in per demand, never silently.
export const HUNTER_MAX_QUESTIONS_COMPLEX = 3;
export const HUNTER_OUTPUT_BUDGET = 8192; // 2048 truncated reasoning -> empty
export const HUNTER_DEFAULT_MODEL = 'beam-contributor';
// Opt-in only; returns null (hunter off) when robot is beam itself.
export function normalizeMaxQuestions(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(HUNTER_MAX_QUESTIONS_COMPLEX, n) : HUNTER_MAX_QUESTIONS;
}
export function defaultHunterModel(robotModel) {
  return robotModel === HUNTER_DEFAULT_MODEL ? null : HUNTER_DEFAULT_MODEL;
}

export const HUNTER_SYSTEM = `Você é o caçador de ambiguidade do Aegis, subagente pré-selo. Leia DEMANDA e RASCUNHO (contrato preenchido pelo fiscal). Procure APENAS ambiguidade material: regra não escrita cuja escolha muda o resultado observável (ordem não definida, fronteira/inclusão não definida, unidade/moeda não definida, quem/quando não definido). NÃO invente ambiguidade onde a demanda já especifica. NÃO pergunte estilo, nome interno ou caso já coberto. FILTRO ANTI-BORDA: NÃO pergunte null/vazio/fora-de-intervalo/tipo inválido nem fronteira defensiva genérica, salvo se a demanda mencionar esse caso e a escolha mudar o resultado principal; pergunta de borda em demanda especificada já quebrou controle (spec04). Se não houver ambiguidade material, responda exatamente {"questions":[]}. Se houver, no máximo 2 perguntas fechadas ask_user, cada uma com 2-3 opções mutuamente exclusivas que resolvem a escolha. Raciocínio curto. Responda SOMENTE JSON válido: {"questions":[{"field":"...","question":"...","options":["...","..."],"why_material":"..."}]}`;

export function buildHunterMessages(demand, draft, maxQuestions = HUNTER_MAX_QUESTIONS) {
  const system = HUNTER_SYSTEM.replace('no máximo 2 perguntas', `no máximo ${normalizeMaxQuestions(maxQuestions)} perguntas`);
  const draftText = typeof draft === 'string' ? draft : JSON.stringify(draft);
  return [
    { role: 'system', content: system },
    { role: 'user', content: `DEMANDA: ${demand}\nRASCUNHO: ${draftText}` },
  ];
}

// Equality normalization for question/option comparison: trim,
// lowercase, strip accent marks (NFD). Raw (first) forms are preserved
// in output; normalization is only for valid/distinct/duplicate calls.
function normalizeHunterText(value) {
  return String(value ?? '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// Filters raw model questions before ask_user. Invalid: question text
// empty after normalization, raw options missing/short, or options
// collapsing below 2 distinct values after normalization. Duplicate:
// same normalized question text OR same normalized option set as an
// EARLIER KEPT question — the first occurrence wins. Repeated options
// inside one question collapse, keeping the first raw form. Returns
// kept questions (capped at HUNTER_MAX_QUESTIONS) and droppedCount
// (invalid + duplicates + dimension + anti-edge; cap overflow is not counted).
const EDGE_PATTERNS = [/\bnull\b/,/\bundefined\b/,/\bnan\b/,/\bvazi[oa]s?\b/,/\bfora d[oe] intervalo\b/,/\btipo invalid[oa]\b/];
const STOPWORDS = new Set(['qual','quais','deve','devem','quando','para','como','onde','quem','isso','esse','essa','saida','resultado','valor']);
function distinctHunterOptions(rawOptions) {
  const options = [];
  const optionNorms = [];
  const seenInQuestion = new Set();
  for (const opt of rawOptions) {
    const norm = normalizeHunterText(opt);
    if (seenInQuestion.has(norm)) continue;
    seenInQuestion.add(norm);
    options.push(String(opt));
    optionNorms.push(norm);
  }
  return { options, optionNorms };
}

function duplicateHunterDimension(fieldNorm, qTokens, seenFields) {
  if (fieldNorm.length < 3 || !seenFields.has(fieldNorm)) return false;
  return [...qTokens].some((token) => seenFields.get(fieldNorm).has(token));
}

function hunterEdgeNotInDemand(questionNorm, optionNorms, demandNorm) {
  const qText = `${questionNorm} ${optionNorms.join(' ')}`;
  return EDGE_PATTERNS.some((re) => re.test(qText) && !re.test(demandNorm));
}

function prepareHunterQuestion(q) {
  if (!q || typeof q.question !== 'string' || !Array.isArray(q.options) || q.options.length < 2) return null;
  const questionNorm = normalizeHunterText(q.question);
  if (!questionNorm) return null;
  const distinct = distinctHunterOptions(q.options);
  if (distinct.optionNorms.length < 2) return null;
  return { questionNorm, options: distinct.options, optionNorms: distinct.optionNorms };
}

function acceptHunterQuestion(q, ctx) {
  const prepared = prepareHunterQuestion(q);
  if (!prepared) return null;
  const { questionNorm, options, optionNorms } = prepared;
  const optionSetKey = [...optionNorms].sort().join('\u0000');
  const fieldNorm = normalizeHunterText(q.field);
  const qTokens = new Set(questionNorm.split(/[^a-z0-9]+/).filter((t) => t.length >= 4 && !STOPWORDS.has(t)));
  if (duplicateHunterDimension(fieldNorm, qTokens, ctx.seenFields)) return null;
  if (hunterEdgeNotInDemand(questionNorm, optionNorms, ctx.demandNorm)) return null;
  if (ctx.seenQuestions.has(questionNorm) || ctx.seenOptionSets.has(optionSetKey)) return null;
  ctx.seenQuestions.add(questionNorm);
  if (fieldNorm.length >= 3 && !ctx.seenFields.has(fieldNorm)) ctx.seenFields.set(fieldNorm, qTokens);
  ctx.seenOptionSets.add(optionSetKey);
  return {
    field: String(q.field ?? ''),
    question: q.question,
    options: options.slice(0, 3),
    why_material: String(q.why_material ?? ''),
  };
}

export function filterHunterQuestions(rawQuestions, { maxQuestions = HUNTER_MAX_QUESTIONS, demand = '' } = {}) {
  const cap = normalizeMaxQuestions(maxQuestions);
  const demandNorm = normalizeHunterText(demand);
  const kept = [];
  let droppedCount = 0;
  const seenQuestions = new Set();
  const seenOptionSets = new Set();
  const seenFields = new Map(); // field -> question tokens
  for (const q of rawQuestions) {
    const accepted = acceptHunterQuestion(q, { demandNorm, seenQuestions, seenOptionSets, seenFields });
    if (!accepted) { droppedCount += 1; continue; }
    kept.push(accepted);
  }
  return { questions: kept.slice(0, cap), droppedCount };
}

export function parseHunterResponse(content, opts = {}) {
  const text = String(content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  if (!text) return { ok: false, error: 'EMPTY_RESPONSE', questions: [], droppedCount: 0 };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { ok: false, error: 'INVALID_JSON', questions: [], droppedCount: 0 }; }
  if (!parsed || !Array.isArray(parsed.questions)) return { ok: false, error: 'MISSING_QUESTIONS', questions: [], droppedCount: 0 };
  const { questions, droppedCount } = filterHunterQuestions(parsed.questions, opts);
  return { ok: true, error: null, questions, droppedCount };
}

// Custo do Detector no ledger: só o que o provider retornou em `usage`.
// Sem usage, usage/cost ficam null com usageSource 'absent' — nenhum
// número é estimado por tabela de preço nem por tamanho do texto.
function validTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function validCostAmount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
function firstTokenCount(raw, keys) {
  for (const key of keys) {
    if (raw[key] !== undefined) return validTokenCount(raw[key]);
  }
  return null;
}

function usageCurrency(raw) {
  return typeof raw.currency === 'string' && /^[A-Za-z]{3}$/u.test(raw.currency) ? raw.currency.toUpperCase() : null;
}

function firstCostAmount(raw) {
  return validCostAmount(raw.cost ?? raw.cost_usd ?? raw.total_cost ?? raw.costUsd);
}

function usageFieldsAbsent(...values) {
  return values.every((value) => value === null);
}

export function normalizeDetectorUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const promptTokens = firstTokenCount(raw, ['prompt_tokens', 'input_tokens', 'promptTokens', 'inputTokens']);
  const completionTokens = firstTokenCount(raw, ['completion_tokens', 'output_tokens', 'completionTokens', 'outputTokens']);
  const reportedTotal = firstTokenCount(raw, ['total_tokens', 'totalTokens']);
  const summed = promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null;
  const totalTokens = reportedTotal ?? summed;
  const costAmount = firstCostAmount(raw);
  if (usageFieldsAbsent(promptTokens, completionTokens, totalTokens, costAmount)) return null;
  return {
    promptTokens, completionTokens, totalTokens,
    cost: costAmount === null ? null : { amount: costAmount, currency: usageCurrency(raw) },
    source: 'provider',
  };
}

// callHunter(messages, {maxTokens}) -> content string, ou
// {content, usage} quando o host/provider retorna usage (host-injected).
// Returns {status:'silent'|'asked'|'failed_open', questions, ledger}.
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function applyHunterUsage(ledger, rawResult) {
  const usage = normalizeDetectorUsage(typeof rawResult === 'string' ? null : rawResult?.usage);
  if (!usage) return;
  ledger.usage = usage;
  ledger.cost = usage.cost;
  ledger.usageSource = 'provider';
}

export async function evaluateAmbiguity({ demand, draft, callHunter, maxQuestions = HUNTER_MAX_QUESTIONS, now = monotonicMs }) {
  const started = now();
  /** @type {{ hunter: boolean, maxQuestions: number, maxTokens: number, status: string | null, error: string | null, questionCount: number, droppedCount: number, latencyMs: number | null, usage: { promptTokens?: number, completionTokens?: number, totalTokens?: number, cost?: { amount: number, currency?: string } | null } | null, cost: { amount: number, currency?: string } | null, usageSource: string }} */
  const ledger = { hunter: true, maxQuestions: normalizeMaxQuestions(maxQuestions), maxTokens: HUNTER_OUTPUT_BUDGET, status: null, error: null, questionCount: 0, droppedCount: 0, latencyMs: null, usage: null, cost: null, usageSource: 'absent' };
  try {
    const rawResult = await callHunter(buildHunterMessages(demand, draft, maxQuestions), { maxTokens: HUNTER_OUTPUT_BUDGET });
    const content = typeof rawResult === 'string' ? rawResult : rawResult?.content;
    applyHunterUsage(ledger, rawResult);
    const draftText = typeof draft === 'string' ? draft : JSON.stringify(draft ?? '');
    const parsed = parseHunterResponse(content, { maxQuestions, demand: `${demand} ${draftText}` });
    if (!parsed.ok) {
      ledger.status = 'failed_open'; ledger.error = parsed.error;
      ledger.latencyMs = now() - started;
      return { status: 'failed_open', questions: [], ledger };
    }
    ledger.droppedCount = parsed.droppedCount;
    // Every question dropped (invalid/duplicate) -> nothing material left.
    ledger.status = parsed.questions.length ? 'asked' : 'silent';
    ledger.questionCount = parsed.questions.length;
    ledger.latencyMs = now() - started;
    return { status: ledger.status, questions: parsed.questions, ledger };
  } catch (err) {
    ledger.status = 'failed_open'; ledger.error = String(err instanceof Error ? err.message : err).slice(0, 200);
    ledger.latencyMs = now() - started;
    return { status: 'failed_open', questions: [], ledger };
  }
}

// True only when the hunter RAN and stayed silent (status 'silent': no
// material ambiguity survived — including all-questions-dropped).
// False for 'asked', 'failed_open' (fail-open is NOT silence — the
// hunter did not vouch for the draft), hunter-off (null/undefined or
// missing status), or malformed input. Read-only; never blocks a seal.
export function isHunterSilent(result) {
  return result?.status === 'silent';
}

// One-line ledger summary wiring isHunterSilent: silence, asked and
// failed_open stay visibly distinct (fail-open never reads as silence).
function hunterUsageText(usage) {
  if (!usage) return ' usage=absent cost=absent';
  const tokens = ` tokens=${usage.totalTokens ?? 'absent'} prompt=${usage.promptTokens ?? 'absent'} completion=${usage.completionTokens ?? 'absent'}`;
  if (!usage.cost) return `${tokens} cost=absent`;
  const currency = usage.cost.currency ? ` ${usage.cost.currency}` : ' (moeda não informada pelo provider)';
  return `${tokens} cost=${usage.cost.amount}${currency}`;
}

function hunterLedgerState(result) {
  if (isHunterSilent(result)) return 'silent';
  return result?.status ?? 'off';
}

export function summarizeHunterLedger(result) {
  const l = result?.ledger ?? {};
  const state = hunterLedgerState(result);
  return `hunter=${state} questions=${l.questionCount ?? result?.questions?.length ?? 0} dropped=${l.droppedCount ?? 0} max=${l.maxQuestions ?? HUNTER_MAX_QUESTIONS}${hunterUsageText(l.usage ?? null)}`;
}
