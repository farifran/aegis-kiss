import { compareCodeUnits, escapeRegex } from './canonical_json.mjs';
import { extractContractSemantics } from './contract_verifier.mjs';

/** @typedef {{ id?: string, title?: string, given?: string, when?: string, then?: string }} ScenarioSpec */
/** @typedef {{ file: string, title: string }} ScenarioEntry */

const scenarioStopwords = new Set([
  'para', 'com', 'sem', 'que', 'uma', 'dos', 'das', 'por', 'nos', 'nas', 'como', 'onde', 'quando',
  'entao', 'dado', 'dada', 'seja', 'sera', 'pelo', 'pela', 'pelos', 'pelas', 'mais', 'menos',
  'cada', 'todo', 'toda', 'todos', 'todas', 'outro', 'outra', 'mesmo', 'mesma', 'deve', 'devem',
  'pode', 'podem', 'nao', 'apos', 'antes', 'depois', 'entre', 'sobre', 'the', 'and', 'for',
  'with', 'from', 'that', 'this', 'when', 'where', 'into', 'only', 'should', 'must', 'does',
  'test', 'tests', 'teste', 'testes', 'spec', 'specs', 'caso', 'casos', 'check', 'checks',
]);

/**
 * @param {string} title
 * @param {string} id
 */
function matchesScenarioId(title, id) {
  const canonicalRe = new RegExp(`(?<![A-Za-z0-9-])${escapeRegex(id)}(?![A-Za-z0-9-]|_\\d)`, 'u');
  if (canonicalRe.test(title)) return true;
  const underscoreId = id.replaceAll('-', '_');
  if (underscoreId === id) return false;
  return new RegExp(`(?<![A-Za-z0-9-])${escapeRegex(underscoreId)}(?![A-Za-z0-9-]|_\\d)`, 'iu').test(title);
}

function normalizeTokenText(text) {
  return String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** @param {string} text @returns {string[]} */
function semanticTokens(text) {
  const normalized = normalizeTokenText(text).replace(/\bac\s*[-_]?\s*\d+(?:-\d+)?\b/gu, ' ');
  return (normalized.match(/[a-z][a-z0-9]{2,}/gu) ?? []).filter((token) => !scenarioStopwords.has(token));
}

/** @param {string} left @param {string} right */
function tokenEquivalent(left, right) {
  if (left === right) return true;
  return left.length >= 4 && right.length >= 4 && (left.startsWith(right) || right.startsWith(left));
}

/** @param {ScenarioSpec} spec @returns {{ titleTokens: string[], allTokens: string[], titleJoined: string, hasTerms: boolean }} */
function buildScenarioTokens(spec) {
  const titleTokens = [...new Set(semanticTokens(spec.title ?? ''))];
  const bodyTokens = [...new Set(semanticTokens([spec.given, spec.when, spec.then].filter(Boolean).join(' ')))];
  const allTokens = [...new Set([...titleTokens, ...bodyTokens])];
  return { titleTokens, allTokens, titleJoined: titleTokens.join(' '), hasTerms: allTokens.length > 0 };
}

/**
 * @param {{ titleTokens: string[], allTokens: string[], titleJoined: string, hasTerms: boolean }} tokens
 * @param {string} title
 */
function scoreEntryTitle(tokens, title) {
  if (!tokens.hasTerms) return 0;
  const semantic = semanticTokens(title);
  const testTokens = [...new Set(semantic)];
  let score = 0;
  for (const token of testTokens) {
    if (tokens.titleTokens.some((item) => item === token)) score += 3;
    else if (tokens.titleTokens.some((item) => tokenEquivalent(item, token))) score += 2;
    else if (tokens.allTokens.some((item) => item === token)) score += 1;
    else if (tokens.allTokens.some((item) => tokenEquivalent(item, token))) score += 1;
  }
  const testJoined = semantic.join(' ');
  if (tokens.titleJoined && testJoined.includes(tokens.titleJoined)) score += 4;
  return score;
}

/** @param {string | null | undefined} contractText */
function resolveScenarioSpecs(contractText) {
  /** @type {Map<string, ScenarioSpec>} */
  const specs = new Map();
  if (typeof contractText !== 'string' || contractText.length === 0) return specs;
  for (const spec of extractContractSemantics(contractText).scenarios ?? []) {
    if (spec && typeof spec.id === 'string') specs.set(spec.id.toUpperCase(), spec);
  }
  return specs;
}

/**
 * @param {Array<string | { file?: string, title?: string }>} entries
 * @param {string[]} titles
 * @returns {ScenarioEntry[]}
 */
function normalizeScenarioEntries(entries = [], titles = []) {
  const raw = entries.length > 0 ? entries : titles;
  return raw.map((entry) => {
    if (typeof entry === 'string') return { file: '', title: entry };
    const object = entry && typeof entry === 'object' ? entry : {};
    return {
      file: typeof object.file === 'string' ? object.file : '',
      title: typeof object.title === 'string' ? object.title : '',
    };
  });
}

/**
 * @param {string[]} scenarioIds
 * @param {ScenarioEntry[]} normalizedEntries
 * @param {Map<string, ScenarioSpec>} specs
 */
function buildScenarioCandidates(scenarioIds, normalizedEntries, specs) {
  return scenarioIds.map((id) => {
    /** @type {ScenarioSpec} */
    const spec = specs.get(id.toUpperCase()) ?? { id, title: '', given: '', when: '', then: '' };
    const tokens = buildScenarioTokens(spec);
    const list = normalizedEntries
      .map((entry, idx) => ({ idx, entry, score: scoreEntryTitle(tokens, entry.title) }))
      .filter((candidate) => matchesScenarioId(candidate.entry.title, id));
    list.sort((left, right) => right.score - left.score
      || compareCodeUnits(left.entry.file, right.entry.file)
      || compareCodeUnits(left.entry.title, right.entry.title));
    return { id, tokens, list };
  });
}

/**
 * @param {ReturnType<typeof buildScenarioCandidates>} candidates
 */
function buildCandidateEdges(candidates) {
  /** @type {Array<{ si: number, cand: { idx: number, entry: ScenarioEntry, score: number } }>} */
  const edges = [];
  candidates.forEach((candidate, si) => {
    for (const cand of candidate.list) edges.push({ si, cand });
  });
  edges.sort((left, right) => right.cand.score - left.cand.score
    || compareCodeUnits(left.cand.entry.file, right.cand.entry.file)
    || compareCodeUnits(left.cand.entry.title, right.cand.entry.title)
    || left.si - right.si);
  return edges;
}

/**
 * @typedef {{ candidates: ReturnType<typeof buildScenarioCandidates>, scenarioToEntry: Map<number, number>, entryOwner: Map<number, number> }} AssignmentState
 */

/**
 * @param {number} si
 * @param {AssignmentState} state
 * @param {Set<number>} seen
 * @returns {boolean}
 */
function tryAssignScenario(si, state, seen) {
  const candidate = state.candidates[si];
  if (!candidate) return false;
  for (const cand of candidate.list) {
    if (seen.has(cand.idx)) continue;
    seen.add(cand.idx);
    const owner = state.entryOwner.get(cand.idx);
    if (owner === undefined || tryAssignScenario(owner, state, seen)) {
      state.entryOwner.set(cand.idx, si);
      state.scenarioToEntry.set(si, cand.idx);
      return true;
    }
  }
  return false;
}

/**
 * @param {ReturnType<typeof buildScenarioCandidates>} candidates
 * @returns {Map<number, number> | null}
 */
function assignScenarios(candidates) {
  /** @type {AssignmentState} */
  const state = { candidates, scenarioToEntry: new Map(), entryOwner: new Map() };
  for (const { si, cand } of buildCandidateEdges(candidates)) {
    if (state.scenarioToEntry.has(si) || state.entryOwner.has(cand.idx)) continue;
    state.scenarioToEntry.set(si, cand.idx);
    state.entryOwner.set(cand.idx, si);
  }
  for (let si = 0; si < candidates.length; si += 1) {
    if (state.scenarioToEntry.has(si)) continue;
    if (!tryAssignScenario(si, state, new Set())) return null;
  }
  return state.scenarioToEntry;
}

/**
 * @param {{ list: Array<{ idx: number, entry: ScenarioEntry, score: number }>, tokens: { hasTerms: boolean }, id: string }} candidate
 * @param {{ score: number } | undefined} chosen
 */
function isAmbiguousCandidate(candidate, chosen) {
  return candidate.list.length > 1 && candidate.tokens.hasTerms && (chosen?.score ?? 0) === 0;
}

/**
 * @param {ReturnType<typeof buildScenarioCandidates>} candidates
 * @param {Map<number, number>} scenarioToEntry
 */
function collectAmbiguousScenarios(candidates, scenarioToEntry) {
  /** @type {Array<{ id: string, titles: string[] }>} */
  const ambiguous = [];
  candidates.forEach((candidate, si) => {
    const chosen = candidate.list.find((item) => item.idx === scenarioToEntry.get(si));
    if (!isAmbiguousCandidate(candidate, chosen)) return;
    ambiguous.push({
      id: candidate.id,
      titles: candidate.list.slice(0, 5).map((item) => `${item.entry.file ? `${item.entry.file}: ` : ''}${item.entry.title}`),
    });
  });
  return ambiguous;
}

/**
 * @param {ReturnType<typeof buildScenarioCandidates>} candidates
 * @param {Map<number, number>} scenarioToEntry
 * @param {ScenarioEntry[]} normalizedEntries
 * @returns {Map<string, ScenarioEntry> | null}
 */
function buildMatchedMap(candidates, scenarioToEntry, normalizedEntries) {
  /** @type {Map<string, ScenarioEntry>} */
  const matched = new Map();
  for (let si = 0; si < candidates.length; si += 1) {
    const candidate = candidates[si];
    const idx = scenarioToEntry.get(si);
    const entry = idx === undefined ? undefined : normalizedEntries[idx];
    if (!candidate || !entry) return null;
    matched.set(candidate.id, entry);
  }
  return matched;
}

/**
 * @param {{ scenarioIds: string[], entries: Array<string | { file?: string, title?: string }>, contractText?: string | null | undefined }} options
 */
function matchScenarioEntries({ scenarioIds, entries, contractText = '' }) {
  const normalizedEntries = normalizeScenarioEntries(entries);
  const candidates = buildScenarioCandidates(scenarioIds, normalizedEntries, resolveScenarioSpecs(contractText));
  if (candidates.some((candidate) => candidate.list.length === 0)) return { ok: /** @type {const} */ (false), kind: 'missing' };
  const scenarioToEntry = assignScenarios(candidates);
  if (!scenarioToEntry) return { ok: /** @type {const} */ (false), kind: 'conflict' };
  const ambiguous = collectAmbiguousScenarios(candidates, scenarioToEntry);
  if (ambiguous.length > 0) return { ok: /** @type {const} */ (false), kind: 'ambiguous', ambiguous };
  const matched = buildMatchedMap(candidates, scenarioToEntry, normalizedEntries);
  if (!matched) return { ok: /** @type {const} */ (false), kind: 'conflict' };
  return { ok: /** @type {const} */ (true), matched };
}

/**
 * @param {{ kind: string, ambiguous?: Array<{ id: string, titles: string[] }> }} result
 * @param {string[]} scenarioIds
 */
function describeDistinctFailure(result, scenarioIds) {
  if (result.kind === 'ambiguous' && Array.isArray(result.ambiguous)) {
    const detail = result.ambiguous.map((item) => `${item.id} (${item.titles.join(' | ')})`).join('; ');
    return `Cenário(s) AC-* com títulos homônimos sem relação semântica suficiente: ${detail}.`;
  }
  return `Cada cenário AC-* do contract.md exige um caso de teste folha distinto (${scenarioIds.join(', ')}).`;
}

/**
 * @param {{
 *   contractText?: string | null | undefined,
 *   scenarios: number,
 *   scenarioIds: string[],
 *   entries?: Array<string | { file?: string, title?: string }>,
 *   titles?: string[],
 *   contextLabel: string,
 *   target: string[],
 *   enforceDistinct?: boolean,
 * }} options
 */
export function checkScenarioCoverage(options) {
  const { contractText, scenarios, scenarioIds, entries, titles, contextLabel, target, enforceDistinct = true } = options;
  const normalizedEntries = normalizeScenarioEntries(entries, titles);
  if (scenarios > 0 && normalizedEntries.length < scenarios) {
    target.push(`contract.md define ${scenarios} cenário(s), mas apenas ${normalizedEntries.length} caso(s) folha ${contextLabel}`);
  }
  if (scenarioIds.length === 0) return;
  const missing = scenarioIds.filter((id) => !normalizedEntries.some((entry) => matchesScenarioId(entry.title, id)));
  if (missing.length > 0) {
    target.push(`Cenários do contract.md ausentes nos títulos folha ${contextLabel}: ${missing.join(', ')}`);
    return;
  }
  if (!enforceDistinct) return;
  const result = matchScenarioEntries({ scenarioIds, entries: normalizedEntries, contractText });
  if (!result.ok) target.push(describeDistinctFailure(result, scenarioIds));
}

/**
 * @param {{ contractText?: string | null | undefined, scenarioIds: string[], entries: Array<string | { file?: string, title?: string }> }} options
 */
export function buildScenarioTrace({ contractText = '', scenarioIds, entries }) {
  const result = matchScenarioEntries({ scenarioIds, entries, contractText });
  if (!result.ok) return [];
  return scenarioIds.map((id) => {
    const entry = result.matched.get(id);
    if (!entry) return { id, status: 'passed', file: '', title: '' };
    return { id, status: 'passed', file: entry.file, title: entry.title };
  });
}
