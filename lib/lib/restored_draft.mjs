// Restored-removed experiment (2026-12-30), opt-in only, off by default.
// Restores three removed mechanisms with their local defects fixed:
// 1) system-filled typed contract draft: model accepts/corrects each field
//    explicitly; stamp/seal is impossible until every field was explicitly
//    accepted or corrected AND a human seals (fixes prefilled stamp hole).
// 2) host orientation envelope ready in the first message, real state only.
// 3) brief pull-only with named paths, no analogous examples.
import { canonicalDigest } from './canonical_json.mjs';
import { planSlices, renderSlicePlan } from './demand_slicing.mjs';

const PATH_RE = /(?:[\w.-]+\/)+[\w.-]+\.(?:mjs|js|ts|tsx|json|md|py)/g;
const RISK_RE = /\b(pagamento|payment|permiss|auth|senha|password|migra|delet|purge|dinheiro|money|ledger)\b/i;

export function buildSystemDraft(demand, knownPaths = [], filePoints = null) {
  const text = String(demand || '');
  const found = [...new Set([...(text.match(PATH_RE) || []), ...knownPaths])];
  const fields = {
    authorizedFiles: found,
    scope: [text.trim()].filter(Boolean),
    outOfScope: [],
    decisions: [],
    risk: RISK_RE.test(text) ? 'high' : 'normal',
    scenarios: [['main', '<confirmar fluxo>', '<dado>', '<quando>', '<resultado>']],
  };
  // Automatic slicing lives OUTSIDE contract fields (the contract schema
  // rejects unknown keys): measured at draft time over the union of named
  // and discovered files, rendered for the human, and bound into the seal
  // digest so the sealed plan is the plan that was shown.
  const slicePlan = planSlices([...found, ...(filePoints || [])]);
  return {
    kind: 'restored-system-draft', version: 1, fields, slicePlan,
    provenance: Object.fromEntries(Object.keys(fields).map((k) => [k, 'system'])),
    explicit: {}, // field -> 'accepted' | 'corrected', set only by explicit model act
    sealed: false, humanSeal: null,
    digest: canonicalDigest({ fields, slicePlan }),
  };
}

export function acceptField(draft, field) {
  if (!(field in draft.fields)) throw new Error(`UNKNOWN_FIELD:${field}`);
  draft.explicit[field] = 'accepted';
  return draft;
}

export function correctField(draft, field, value) {
  if (!(field in draft.fields)) throw new Error(`UNKNOWN_FIELD:${field}`);
  draft.fields[field] = value;
  draft.provenance[field] = 'model-corrected';
  draft.explicit[field] = 'corrected';
  draft.digest = canonicalDigest({ fields: draft.fields, slicePlan: draft.slicePlan });
  return draft;
}

export function pendingFields(draft) {
  return Object.keys(draft.fields).filter((k) => !draft.explicit[k]);
}

// Stamp/seal gate: the prefilled hole was sealing system text nobody had
// reviewed. Here seal requires explicit accept/correct on EVERY field plus
// a human seal actor; model/system actors can never seal.
export function sealDraft(draft, actor) {
  const pending = pendingFields(draft);
  if (pending.length) return { ok: false, code: 'DRAFT_FIELDS_NOT_EXPLICIT', pending };
  if (actor !== 'human') return { ok: false, code: 'SEAL_REQUIRES_HUMAN', pending: [] };
  // Recompute: a plan/field mutated after acceptance must not seal under
  // the old digest.
  draft.digest = canonicalDigest({ fields: draft.fields, slicePlan: draft.slicePlan });
  draft.sealed = true; draft.humanSeal = { actor, digest: draft.digest };
  return { ok: true, code: 'SEALED', digest: draft.digest };
}

export function hostOrientation({ demand, draft, paths = [], state = {} }) {
  return {
    kind: 'host-orientation', version: 1,
    demand: String(demand || ''),
    draftDigest: draft?.digest ?? null,
    pendingFields: draft ? pendingFields(draft) : [],
    nextAction: draft && pendingFields(draft).length
      ? 'accept-or-correct-each-draft-field' : 'await-human-seal',
    slicePlan: draft?.slicePlan ?? null,
    slicePlanText: draft?.slicePlan ? renderSlicePlan(draft.slicePlan) : null,
    briefPaths: paths, // pull-only: named paths, content not inlined
    state, // real state only, supplied by host, never invented here
  };
}

export function briefPullOnly(paths = []) {
  // Keep first-occurrence order, ignore non-strings and empty/whitespace-only
  // entries, trim each path, then dedupe repeated paths.
  const seen = new Set();
  const lines = [];
  for (const p of paths) {
    if (typeof p !== 'string') continue;
    const t = p.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    lines.push(`- ${t}`);
  }
  return ['Brief (pull-only, leia sob demanda):', ...lines].join('\n');
}
