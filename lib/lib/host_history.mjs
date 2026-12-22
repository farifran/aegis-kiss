// Stub de histórico do host: o brief pré-injetado é evidência já consumida
// após a decisão; reenviá-lo íntegro a cada turno era resíduo medido do
// gap com/sem Aegis. Mas reescrever histórico estoura o cache de prefixo
// do provedor (token fresh ≈5× o cached, medido 2026-12-22 na demanda
// grande 2: stub tardio gerou 2 chamadas com ~22k tokens fresh e explicou
// ~52% do gap de custo). Regra: stubar só a mensagem do brief, só cedo
// (histórico ainda pequeno, bust barato) e nunca envelopes de ferramenta
// (pequenos; reenviados via cache custam menos que o bust). Puro e
// fail-open: forma desconhecida passa intacta; nada aqui decide
// governança, só compacta o que já foi decidido.

// Acima disto o bust de cache custa mais que o brief reenviado via cache
// pelo resto típico do run; melhor manter o histórico append-only.
const STUB_MAX_HISTORY_CHARS = 40_000;

export const ENVELOPE_MARKER = '[AEGIS_ENVELOPE]';

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseEnvelopeText(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const jsonText = trimmed.startsWith(ENVELOPE_MARKER)
    ? trimmed.slice(ENVELOPE_MARKER.length).trim()
    : trimmed;
  if (!jsonText.startsWith('{') || !jsonText.includes('"aegis.protocol.v2"')) return null;
  // Hosts anexam notas após o JSON do envelope (ex.: selo aplicado);
  // sem tolerar o texto extra, o envelope não era reconhecido e o stub
  // do brief só disparava num observe tardio, com bust caro.
  const objectText = extractFirstJsonObject(jsonText);
  if (!objectText) return null;
  try {
    const parsed = JSON.parse(objectText);
    return isPlainRecord(parsed) && parsed.protocol === 'aegis.protocol.v2' ? parsed : null;
  } catch { return null; }
}

/** Primeiro objeto JSON balanceado do texto (strings/escapes respeitados). */
function extractFirstJsonObject(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(0, index + 1);
    }
  }
  return null;
}

/** Stub compacto de um envelope já substituído por um mais novo. */
export function stubEnvelope(envelope) {
  const { state, actor, action, errors, result } = envelope ?? {};
  const codes = (Array.isArray(errors) ? errors : []).map((error) => String(error?.code ?? ''));
  const stub = {
    protocol: 'aegis.protocol.v2', superseded: true,
    state: state ?? null, actor: actor ?? null, action: action?.id ?? null,
  };
  if (codes.length > 0) stub.errors = codes;
  if (typeof result?.code === 'string') stub.result = result.code;
  return stub;
}

function envelopeInMessage(message) {
  if (!isPlainRecord(message)) return null;
  if (typeof message.content === 'string') {
    // Envelope pré-injetado convive com o brief no mesmo texto: o marcador
    // delimita o JSON até o fim da mensagem.
    const markerAt = message.content.indexOf(ENVELOPE_MARKER);
    if (markerAt >= 0) return parseEnvelopeText(message.content.slice(markerAt));
    return parseEnvelopeText(message.content);
  }
  return null;
}

function stubMessageContent(message, envelope) {
  const stubText = `${ENVELOPE_MARKER} ${JSON.stringify(stubEnvelope(envelope))}`;
  if (typeof message.content !== 'string') return message;
  // Brief pré-injetado também é evidência já consumida após a decisão:
  // stubar só o envelope manteria o brief íntegro reenviado a cada turno.
  return { ...message, content: stubText };
}

/** Mensagem do brief pré-injetado (marcador com brief antes dele), ainda íntegra. */
function isPreinjectedBrief(message) {
  if (typeof message?.content !== 'string') return false;
  const markerAt = message.content.indexOf(ENVELOPE_MARKER);
  return markerAt > 0 && !message.content.includes('"superseded":true');
}

function historyChars(messages) {
  let total = 0;
  for (const message of messages) {
    if (typeof message?.content === 'string') total += message.content.length;
    if (Array.isArray(message?.tool_calls)) {
      for (const toolCall of message.tool_calls) {
        total += String(toolCall?.function?.arguments ?? '').length;
      }
    }
  }
  return total;
}

function stubActCall(toolCall) {
  const fn = toolCall?.function;
  if (!isPlainRecord(fn) || typeof fn.name !== 'string') return toolCall;
  if (!fn.name.endsWith('aegis_act')) return toolCall;
  let action = null;
  try { action = JSON.parse(fn.arguments ?? '{}')?.action ?? null; } catch { /* forma livre */ }
  return {
    ...toolCall,
    // Sem revision/payload no stub: placeholder ('consumed') vazou para o
    // modelo, que o copiou como revision real em loop medido ao vivo.
    function: { ...fn, arguments: JSON.stringify({ action, superseded: true }) },
  };
}

/**
 * Compacta o histórico OpenAI-style uma única vez e cedo: quando um
 * envelope mais novo substitui o pré-injetado, a mensagem do brief (e os
 * argumentos do act que o consumiu, no mesmo bust) vira stub. Envelopes
 * de ferramenta nunca são stubados e histórico já grande não é reescrito:
 * nos dois casos o bust de cache de prefixo custa mais que o reenvio via
 * cache. Retorna array novo; mensagens intactas passam por referência.
 * @param {any[]} messages
 */
export function stubSupersededEnvelopes(messages) {
  if (!Array.isArray(messages)) return messages;
  const envelopeAt = [];
  messages.forEach((message, index) => {
    if (envelopeInMessage(message)) envelopeAt.push(index);
  });
  if (envelopeAt.length <= 1) return messages;
  const currentAt = envelopeAt.at(-1);
  const briefAt = envelopeAt.find((index) => index !== currentAt && isPreinjectedBrief(messages[index]));
  if (briefAt === undefined) return messages;
  if (historyChars(messages) > STUB_MAX_HISTORY_CHARS) return messages;
  return messages.map((message, index) => {
    let next = message;
    if (index === briefAt) {
      next = stubMessageContent(next, envelopeInMessage(message));
    }
    // Act anterior ao envelope vigente já foi consumido; stubar junto do
    // brief mantém um único bust. O act que responde ao envelope vigente
    // (depois dele) fica íntegro.
    if (index < currentAt && Array.isArray(next?.tool_calls)) {
      next = { ...next, tool_calls: next.tool_calls.map(stubActCall) };
    }
    return next;
  });
}

/** Texto de pré-injeção: brief + envelope vigente marcado p/ stub futuro. */
export function preinjectedEnvelopeText(briefText, envelope) {
  const instruction = 'Envelope Aegis pré-injetado pelo host (observe+start já executados): execute action.id via aegis_act com esta revision, sem chamar aegis_observe. Brief acima é evidência de discovery.';
  return `${briefText}\n\n${instruction}\n${ENVELOPE_MARKER} ${JSON.stringify(envelope)}`;
}
