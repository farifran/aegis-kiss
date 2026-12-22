// Stub de histórico do host: envelope antigo é governança já consumida.
// Reenviá-lo íntegro a cada turno era o resíduo medido do gap com/sem
// Aegis (~5k prompt tokens/run): o host substitui envelopes substituídos
// (e os argumentos do act que os consumiu) por um stub compacto, mantendo
// íntegro só o envelope vigente — única ação legal, schema e diagnóstico
// atuais nunca são stubados. Puro e fail-open: forma desconhecida passa
// intacta; nada aqui decide governança, só compacta o que já foi decidido.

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
  try {
    const parsed = JSON.parse(jsonText);
    return isPlainRecord(parsed) && parsed.protocol === 'aegis.protocol.v2' ? parsed : null;
  } catch { return null; }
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
  const markerAt = message.content.indexOf(ENVELOPE_MARKER);
  // Brief pré-injetado também é evidência já consumida após a decisão:
  // stubar só o envelope manteria o brief íntegro reenviado a cada turno.
  if (markerAt >= 0) return { ...message, content: stubText };
  return { ...message, content: stubText };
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
 * Compacta o histórico OpenAI-style: todo envelope Aegis exceto o último
 * (vigente) vira stub, e argumentos de aegis_act já consumidos idem.
 * Retorna array novo; mensagens sem envelope passam por referência.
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
  return messages.map((message, index) => {
    let next = message;
    if (index !== currentAt && envelopeAt.includes(index)) {
      next = stubMessageContent(next, envelopeInMessage(message));
    }
    // Act anterior ao envelope vigente já foi consumido; o act que ainda
    // responde ao envelope vigente (depois dele) fica íntegro.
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
