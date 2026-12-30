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
// never personal code/data. Any hunter failure
// (throw, empty, invalid JSON) fails OPEN with a ledger record: the
// seal is never blocked by the hunter, so it cannot become a toll.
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

export function parseHunterResponse(content) {
  const text = String(content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  if (!text) return { ok: false, error: 'EMPTY_RESPONSE', questions: [] };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { ok: false, error: 'INVALID_JSON', questions: [] }; }
  if (!parsed || !Array.isArray(parsed.questions)) return { ok: false, error: 'MISSING_QUESTIONS', questions: [] };
  const questions = parsed.questions
    .filter((q) => q && typeof q.question === 'string' && Array.isArray(q.options) && q.options.length >= 2)
    .slice(0, HUNTER_MAX_QUESTIONS)
    .map((q) => ({
      field: String(q.field ?? ''),
      question: q.question,
      options: q.options.slice(0, 3).map(String),
      why_material: String(q.why_material ?? ''),
    }));
  return { ok: true, error: null, questions };
}

// callHunter(messages, {maxTokens}) -> content string (host-injected).
// Returns {status:'silent'|'asked'|'failed_open', questions, ledger}.
export async function evaluateAmbiguity({ demand, draft, callHunter, now = () => Date.now() }) {
  const started = now();
  const ledger = { hunter: true, maxTokens: HUNTER_OUTPUT_BUDGET, status: null, error: null, questionCount: 0, latencyMs: null };
  try {
    const content = await callHunter(buildHunterMessages(demand, draft), { maxTokens: HUNTER_OUTPUT_BUDGET });
    const parsed = parseHunterResponse(content);
    if (!parsed.ok) {
      ledger.status = 'failed_open'; ledger.error = parsed.error;
      ledger.latencyMs = now() - started;
      return { status: 'failed_open', questions: [], ledger };
    }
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
