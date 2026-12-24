// Decisão pré-preenchida pelo sistema (pulo do gato, degrau 3): quando a
// discovery é confiante, o sistema monta e pré-valida a decisão a partir de
// demanda + arquivos selecionados; o modelo corrige via {patch:{...}}
// incluindo scenarios autorados (ensaio dos literais; sem carimbo accept),
// (output + raciocínio + reparos). Gate estrito: qualquer dúvida de
// discovery, risco ou forma => nenhuma oferta, fluxo normal. A proveniência
// entra em decisions (dentro do digest selado): quem pré-preencheu, quem
// aceitou/corrigiu e quais campos — selo humano continua vendo tudo.

const RISK_DEMAND_PATTERN = /(auth|senha|password|pagamento|payment|migra[çc][ãa]o|migration|delet|exclu|remov|seguran[çc]a|security|cripto|token|credencial)/iu;
const TEST_PATH_PATTERN = /(\.test\.|\.spec\.|_test\.|test_[^/]*\.py$|\/tests?\/)/u;
const MAX_SELECTED_FILES = 4;
const MAX_DEMAND_CHARS = 240;

function singleLine(text, max) {
  const line = String(text ?? '').replace(/\s+/gu, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function confidentFiles(brief, text) {
  const discovery = brief?.discovery ?? {};
  const confident = discovery.status === 'CANDIDATES'
    && Array.isArray(discovery.reasons) && discovery.reasons.length === 0
    && !RISK_DEMAND_PATTERN.test(text);
  if (!confident) return null;
  const files = [...new Set((discovery.candidates ?? [])
    .filter((c) => c?.role === 'selected' && typeof c.path === 'string' && c.path.length > 0)
    .map((c) => c.path))];
  // Sem teste companheiro autorizado, o close cobra o que o accept não deu.
  const usable = files.length > 0 && files.length <= MAX_SELECTED_FILES
    && files.some((path) => TEST_PATH_PATTERN.test(path))
    && !files.some((path) => RISK_DEMAND_PATTERN.test(path));
  return usable ? files : null;
}

/** Monta a decisão pré-preenchida ou null fora do gate confiante.
 * Pré-validação (verifyContract) é do chamador: só oferta o que já passa.
 * @param {{ brief?: any, demand?: string }} [options] */
export function buildPrefilledDecision({ brief, demand } = {}) {
  const discovery = brief?.discovery ?? {};
  const fullText = String(demand ?? brief?.intent ?? '').replace(/\s+/gu, ' ').trim();
  // Demanda longa não trunca em silêncio nem esconde risco após o teto.
  if (!fullText || fullText.length > MAX_DEMAND_CHARS) return null;
  const text = fullText;
  const files = confidentFiles(brief, text);
  if (!files) return null;
  const title = singleLine(text, 60);
  const decision = {
    authorizedFiles: files,
    scope: [text],
    decisions: ['sistema: decisão pré-preenchida de discovery confiante (CANDIDATES, sem razões); modelo corrige via patch incluindo scenarios'],
    scenarios: [
      ['main', title, 'demanda registrada no brief', 'implementação aplicada nos arquivos autorizados', 'comportamento da demanda vale, provado por teste AC-1'],
      ['boundary', 'limite da demanda', 'caso limite do comportamento descrito na demanda', 'implementação aplicada nos arquivos autorizados', 'limite tratado sem regressão, provado por teste AC-2'],
    ],
  };
  return {
    decision,
    provenance: {
      source: 'system_prefill',
      discoveryStatus: discovery.status,
      authorizedFiles: files,
      sourceSnapshotDigest: brief?.sourceSnapshotDigest ?? null,
    },
  };
}

/**
 * Resolve payload patch contra a decisão armazenada.
 * Retorna { decision, mode, patchedFields } ou { errorField }.
 * @param {any} payload @param {any} stored
 */
export function resolvePrefilledPayload(payload, stored) {
  if (payload?.patch === undefined) return null;
  if (Object.keys(payload ?? {}).length !== 1) return { errorField: '/payload/patch' };
  if (!stored?.decision) return { errorField: '/payload/patch', code: 'PREFILL_NOT_AVAILABLE' };
  return applyPatch(payload.patch, stored);
}

function applyPatch(patch, stored) {
  const valid = patch && typeof patch === 'object' && !Array.isArray(patch)
    && Object.keys(patch).length > 0;
  if (!valid) return { errorField: '/payload/patch' };
  // Cenários genéricos do sistema não selam: modelo autora os seus.
  if (!Array.isArray(patch.scenarios) || patch.scenarios.length === 0) return { errorField: '/payload/patch/scenarios' };
  const patchedFields = Object.keys(patch).sort();
  const baseDecisions = patch.decisions ?? stored.decision.decisions ?? [];
  return {
    mode: 'patch', patchedFields,
    decision: {
      ...stored.decision, ...patch,
      decisions: [...baseDecisions, `modelo: corrigiu via patch os campos ${patchedFields.join(', ')}`],
    },
  };
}
