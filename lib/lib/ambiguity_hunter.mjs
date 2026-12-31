// Ambiguity hunter (2026-12-30), opt-in pre-seal subagent, fail-open.
// Forensic finding: hard-02 false-green was an unwritten rule ("array
// ordenado" without defining order) that syntax/probe gate cannot bar.
// The hunter reads demand+draft before seal and asks at most 2 closed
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
// seal: fail-open untouched, max 2 questions, silence when nothing
// material survives.
export const HUNTER_MAX_QUESTIONS = 2;
export const HUNTER_OUTPUT_BUDGET = 8192; // 2048 truncated reasoning -> empty
export const HUNTER_DEFAULT_MODEL = 'beam-contributor';
// Opt-in only; returns null (hunter off) when robot is beam itself.
export function defaultHunterModel(robotModel) {
  return robotModel === HUNTER_DEFAULT_MODEL ? null : HUNTER_DEFAULT_MODEL;
}

export const HUNTER_SYSTEM = `Você é o caçador de ambiguidade do Aegis, subagente pré-selo. Leia DEMANDA e RASCUNHO (contrato preenchido pelo fiscal). Procure APENAS ambiguidade material: regra não escrita cuja escolha muda o resultado observável (ordem não definida, fronteira/inclusão não definida, unidade/moeda não definida, quem/quando não definido). NÃO invente ambiguidade onde a demanda já especifica. NÃO pergunte estilo, nome interno ou caso já coberto. FILTRO ANTI-BORDA: NÃO pergunte null/vazio/fora-de-intervalo/tipo inválido nem fronteira defensiva genérica, salvo se a demanda mencionar esse caso e a escolha mudar o resultado principal; pergunta de borda em demanda especificada já quebrou controle (spec04). Se não houver ambiguidade material, responda exatamente {"questions":[]}. Se houver, no máximo 2 perguntas fechadas ask_user, cada uma com 2-3 opções mutuamente exclusivas que resolvem a escolha. Raciocínio curto. Responda SOMENTE JSON válido: {"questions":[{"field":"...","question":"...","options":["...","..."],"why_material":"..."}]}`;

export function buildHunterMessages(demand, draft) {
  const draftText = typeof draft === 'string' ? draft : JSON.stringify(draft);
  return [
    { role: 'system', content: HUNTER_SYSTEM },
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
// (invalid + duplicates only; cap overflow is not counted).
export function filterHunterQuestions(rawQuestions) {
  const kept = [];
  let droppedCount = 0;
  const seenQuestions = new Set();
  const seenOptionSets = new Set();
  for (const q of rawQuestions) {
    if (!q || typeof q.question !== 'string' || !Array.isArray(q.options) || q.options.length < 2) {
      droppedCount += 1;
      continue;
    }
    const questionNorm = normalizeHunterText(q.question);
    if (!questionNorm) {
      droppedCount += 1; // empty question text
      continue;
    }
    const options = [];
    const optionNorms = [];
    const seenInQuestion = new Set();
    for (const opt of q.options) {
      const norm = normalizeHunterText(opt);
      if (seenInQuestion.has(norm)) continue; // repeated option: keep first raw form
      seenInQuestion.add(norm);
      options.push(String(opt));
      optionNorms.push(norm);
    }
    if (optionNorms.length < 2) {
      droppedCount += 1; // fewer than 2 distinct options after normalization
      continue;
    }
    const optionSetKey = [...optionNorms].sort().join('\u0000');
    if (seenQuestions.has(questionNorm) || seenOptionSets.has(optionSetKey)) {
      droppedCount += 1; // duplicate of an earlier kept question: first wins
      continue;
    }
    seenQuestions.add(questionNorm);
    seenOptionSets.add(optionSetKey);
    kept.push({
      field: String(q.field ?? ''),
      question: q.question,
      options: options.slice(0, 3),
      why_material: String(q.why_material ?? ''),
    });
  }
  return { questions: kept.slice(0, HUNTER_MAX_QUESTIONS), droppedCount };
}

export function parseHunterResponse(content) {
  const text = String(content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  if (!text) return { ok: false, error: 'EMPTY_RESPONSE', questions: [], droppedCount: 0 };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { ok: false, error: 'INVALID_JSON', questions: [], droppedCount: 0 }; }
  if (!parsed || !Array.isArray(parsed.questions)) return { ok: false, error: 'MISSING_QUESTIONS', questions: [], droppedCount: 0 };
  const { questions, droppedCount } = filterHunterQuestions(parsed.questions);
  return { ok: true, error: null, questions, droppedCount };
}

// callHunter(messages, {maxTokens}) -> content string (host-injected).
// Returns {status:'silent'|'asked'|'failed_open', questions, ledger}.
export async function evaluateAmbiguity({ demand, draft, callHunter, now = () => Date.now() }) {
  const started = now();
  const ledger = { hunter: true, maxTokens: HUNTER_OUTPUT_BUDGET, status: null, error: null, questionCount: 0, droppedCount: 0, latencyMs: null };
  try {
    const content = await callHunter(buildHunterMessages(demand, draft), { maxTokens: HUNTER_OUTPUT_BUDGET });
    const parsed = parseHunterResponse(content);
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
    ledger.status = 'failed_open'; ledger.error = String(err?.message ?? err).slice(0, 200);
    ledger.latencyMs = now() - started;
    return { status: 'failed_open', questions: [], ledger };
  }
}
