// Automatic demand slicing (2027-01-01). Lesson from the Askesis lint
// demand: 43 files / 329 warnings in one shot made the strong robot spend
// 90 calls exploring without editing; sliced by file it finished. The map
// saves exploration when the destination is one place; when the destination
// is the whole city, slicing is what saves. So the fiscal measures the
// demand at draft time and slices automatically -- visible in the plan the
// human seals, never hidden, no extra question. Small demands are untouched.
// Dependent files stay together (connected components); only independent
// groups are packed into slices capped by files and change points.
import { canonicalDigest } from './canonical_json.mjs';

export const SLICE_LIMITS = Object.freeze({
  // Provisional, from one lint-like demand measured 2027-01-01: multi-file
  // slices stalled in exploration (0-2 of 60/60/42/20 warnings removed at
  // the call cap); single-file slices zeroed, even at 112 points. So a
  // slice is one file until a demand of another nature says otherwise.
  // Declared dependents still travel together as one oversized slice,
  // flagged, never split by force.
  maxFilesPerSlice: 1,
  maxPointsPerSlice: 60,
  // A single large file is sub-sliced by change points (2027-01-01 loop:
  // 112/26/26/12-point files stalled whole at a flat 15-call cap; the
  // 112-point file had zeroed before with more room). Each sub-slice gets
  // a call cap proportional to its points, and every slice must prove
  // types, not only lint, before closing.
  subSliceMaxPoints: 30,
  baseCapCalls: 10,
  capCallsPerPoint: 0.8,
  maxCapCalls: 40,
  // A demand at or under both totals stays whole: no ceremony for small work.
  wholeMaxFiles: 8,
  wholeMaxPoints: 80,
});

export function normPath(p) {
  return String(p).trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\.\//, '');
}
function normFiles(files) {
  if (!Array.isArray(files)) return [];
  const seen = new Map();
  for (const f of files) {
    const raw = typeof f === 'string' ? f : f?.path;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const path = normPath(raw);
    const points = Number.isFinite(f?.points) && f.points > 0 ? Math.ceil(f.points) : 1;
    const deps = (Array.isArray(f?.deps) ? f.deps : []).filter((d) => typeof d === 'string').map(normPath);
    const prev = seen.get(path);
    // Same file measured twice is the same measurement: max, never sum.
    if (prev) { prev.points = Math.max(prev.points, points); prev.deps.push(...deps); }
    else seen.set(path, { path, points, deps: [...deps] });
  }
  return [...seen.values()];
}

// Connected components over declared deps (only deps inside the demand).
// A component is never split: files that depend on each other travel
// together, even if that makes one slice exceed the caps (flagged).
function components(files) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const parent = new Map(files.map((f) => [f.path, f.path]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (const f of files) for (const d of f.deps) {
    if (!byPath.has(d) || d === f.path) continue;
    const a = find(f.path); const b = find(d);
    if (a !== b) parent.set(a, b);
  }
  const groups = new Map();
  for (const f of files) {
    const r = find(f.path);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(f);
  }
  return [...groups.values()].map((g) => ({
    files: g.map((f) => f.path).sort(),
    points: g.reduce((s, f) => s + f.points, 0),
  })).sort((a, b) => b.points - a.points || (a.files[0] < b.files[0] ? -1 : 1));
}

export function capCallsFor(points, limitsIn = SLICE_LIMITS) {
  const limits = { ...SLICE_LIMITS, ...(limitsIn || {}) };
  if (!Number.isFinite(points) || points < 0) points = 0;
  return Math.min(limits.maxCapCalls,
    Math.max(limits.baseCapCalls + 2, Math.ceil(limits.baseCapCalls + points * limits.capCallsPerPoint)));
}

// Split one oversized single-file component into point-range sub-slices.
// Ranges are sequential and cover every point exactly once; execution is
// sequential per file (same file never edited in parallel).
function subSlices(comp, limits) {
  if (comp.points <= limits.maxPointsPerSlice) return null;
  const n = Math.ceil(comp.points / limits.subSliceMaxPoints);
  const out = [];
  let start = 1;
  for (let i = 0; i < n; i++) {
    const pts = i === n - 1 ? comp.points - start + 1 : Math.ceil(comp.points / n);
    out.push({ files: [...comp.files], points: pts, oversized: false, oversizedReason: null,
      subSlice: { index: i + 1, total: n, pointStart: start, pointEnd: start + pts - 1 } });
    start += pts;
  }
  return out;
}

export function planSlices(files, limitsIn = SLICE_LIMITS) {
  const limits = { ...SLICE_LIMITS, ...(limitsIn || {}) };
  for (const k of Object.keys(SLICE_LIMITS)) {
    if (!Number.isFinite(limits[k]) || limits[k] <= 0) limits[k] = SLICE_LIMITS[k];
  }
  const norm = normFiles(files);
  const totalPoints = norm.reduce((s, f) => s + f.points, 0);
  const whole = norm.length <= limits.wholeMaxFiles && totalPoints <= limits.wholeMaxPoints && norm.every((f) => f.points <= limits.maxPointsPerSlice);
  let slices;
  if (whole) {
    // A small demand staying whole is the design, never "oversized".
    slices = norm.length ? [{ files: norm.map((f) => f.path).sort(), points: totalPoints, oversized: false, oversizedReason: null }] : [];
  } else {
    slices = [];
    for (const comp of components(norm)) {
      const subs = comp.files.length === 1 ? subSlices(comp, limits) : null;
      if (subs) { slices.push(...subs); continue; }
      if (comp.files.length > 1) {
        // Big file inside a dependency component: sub-slice it by points,
        // sequential and flagged; the rest of the component travels first.
        const bigOnes = norm.filter((f) => comp.files.includes(f.path) && f.points > limits.maxPointsPerSlice);
        if (bigOnes.length) {
          const rest = comp.files.filter((f) => !bigOnes.some((b) => b.path === f));
          if (rest.length) slices.push({ files: rest, points: comp.points - bigOnes.reduce((a, b) => a + b.points, 0),
            oversized: rest.length > limits.maxFilesPerSlice, oversizedReason: rest.length > limits.maxFilesPerSlice ? 'dependencias' : null });
          for (const b of bigOnes) for (const sub of subSlices({ files: [b.path], points: b.points }, limits) || [])
            slices.push({ ...sub, oversized: true, oversizedReason: 'dependencias+pontos' });
          continue;
        }
      }
      // First-fit into an existing slice that still respects both caps.
      const target = slices.find((s) => !s.oversized
        && s.files.length + comp.files.length <= limits.maxFilesPerSlice
        && s.points + comp.points <= limits.maxPointsPerSlice);
      if (target) { target.files.push(...comp.files); target.points += comp.points; }
      else {
        const byDeps = comp.files.length > limits.maxFilesPerSlice;
        const byPoints = comp.points > limits.maxPointsPerSlice;
        slices.push({
          files: [...comp.files], points: comp.points,
          oversized: byDeps || byPoints,
          // Honest reason in the sealed plan: a lone 112-point file is a
          // points overflow, not tied dependencies.
          oversizedReason: byDeps && byPoints ? 'dependencias+pontos' : byDeps ? 'dependencias' : byPoints ? 'pontos' : null,
        });
      }
    }
    for (const s of slices) s.files.sort();
  }
  const plan = {
    kind: 'slice-plan', version: 2,
    automatic: !whole && slices.length > 1,
    reason: whole
      ? `demanda pequena (${norm.length} arquivos, ${totalPoints} pontos): sem fatiar`
      : slices.length > 1
        ? `demanda grande (${norm.length} arquivos, ${totalPoints} pontos): fatiada em ${slices.length} fatias (subfatias do mesmo arquivo são sequenciais, nunca paralelas)`
        : `demanda grande (${norm.length} arquivos, ${totalPoints} pontos) mas não fatiável sem separar dependências: vai junta, sinalizada`,
    totalFiles: norm.length, totalPoints,
    slices: slices.map((s, i) => ({ id: i + 1, ...s, capCalls: capCallsFor(s.points, limits), proof: 'lint focal da fatia + typecheck do projeto sem erro novo neste arquivo (baseline antes da fatia); erro de tipo novo bloqueia a fatia' })),
  };
  plan.digest = canonicalDigest(plan);
  return plan;
}

// Human-readable plan lines for the draft the owner seals.
export function renderSlicePlan(plan) {
  if (!plan || !plan.slices?.length) return 'Plano de fatias: nenhum arquivo.';
  const head = plan.automatic
    ? `Plano de fatias (automático, ${plan.reason}):`
    : `Plano de fatias (${plan.reason}):`;
  const note = (s) => !s.oversized ? ''
    : s.oversizedReason === 'pontos' ? ' (acima do teto de pontos: arquivo único, vai inteiro)'
    : s.oversizedReason === 'dependencias+pontos' ? ' (acima do teto: dependências amarradas e pontos, vai junta)'
    : ' (acima do teto: dependências amarradas, vai junta)';
  const lines = plan.slices.map((s) =>
    `- Fatia ${s.id}: ${s.files.length} arquivos, ${s.points} pontos${s.subSlice ? ` (subfatia ${s.subSlice.index}/${s.subSlice.total}, pontos ${s.subSlice.pointStart}-${s.subSlice.pointEnd}, sequencial no arquivo)` : ''}${note(s)} — teto ${s.capCalls ?? capCallsFor(s.points)} chamadas, prova lint+tipos — ${s.files.join(', ')}`);
  return [head, ...lines].join('\n');
}

// Direct-close strategy (2027-01-01, after the suspended pre-lint arm):
// slicing alone multiplied ceremony (46 cold slices, >6.1M tokens, still
// open) while the first manual close used a warm deterministic batch,
// cheap proof during, and full proof once at closing. So a large
// repetitive demand with a proven mechanical transform available is
// planned deterministic-first: batch with no robot, cheap focal proof
// per batch (revert on regression vs baseline), robot only on what
// needs judgment, full proof at closing. Dominance alone does not prove
// a safe transform exists, so the caller must declare one. The budget
// Batch-by-pattern refinement (2027-01-01, lote-padrão arm): proving
// one candidate at a time was too slow (greedy kept 188/319 in ~15min);
// grouping by structural pattern, inferring the type from context in
// one checker pass, applying as a batch and isolating breakage by
// reverting only error-attributed occurrences kept 195/317 in 96s with
// zero robot tokens. The budget
// guard is the follow-up Rafael asked for: project from robot tokens per
// robot point resolved (deterministic points never dilute it); stop
// early past the named parameter instead of discovering inefficiency
// at the end. No parameter, no guard claim.
export function planExecution(files, opts = {}) {
  const norm = normFiles(files);
  const totalPoints = norm.reduce((s, f) => s + f.points, 0);
  if (!norm.length || !totalPoints) {
    const plan = { kind: 'execution-plan', version: 1, strategy: 'noop',
      reason: 'demanda vazia: nada a executar', totalFiles: 0, totalPoints: 0,
      dominantKind: null, dominantShare: 0, phases: [], budgetTokens: null,
      guard: 'sem execução, sem guarda' };
    plan.digest = canonicalDigest(plan); return plan;
  }
  const kinds = (opts && typeof opts.kinds === 'object' && opts.kinds) || {};
  // Reconcile kind counts with measured points: cap each at the total and
  // scale down if their sum exceeds it (other unit / double counting).
  let entries = Object.entries(kinds).filter(([, n]) => Number.isFinite(n) && n > 0)
    .map(([k, n]) => [k, Math.min(n, totalPoints)]).sort((a, b) => b[1] - a[1]);
  const kindSum = entries.reduce((s, [, n]) => s + n, 0);
  if (kindSum > totalPoints) entries = entries.map(([k, n]) => [k, n * totalPoints / kindSum]);
  const dominant = entries[0] || null;
  const tied = dominant && entries[1] && Math.abs(entries[1][1] - dominant[1]) < 0.5;
  const dominantShare = dominant ? dominant[1] / totalPoints : 0;
  const repetitive = totalPoints >= 80 && dominantShare >= 0.7 && !tied;
  const transform = !!(opts && opts.mechanicalTransform);
  const deterministic = repetitive && transform;
  const budget = opts && Number.isFinite(opts.budgetTokens) && opts.budgetTokens > 0
    ? Math.floor(opts.budgetTokens) : null;
  const pct = Math.floor(dominantShare * 100);
  const plan = {
    kind: 'execution-plan', version: 1,
    strategy: deterministic ? 'deterministic-first' : 'sliced-robot',
    reason: deterministic
      ? `demanda repetitiva (${totalPoints} pontos, ${pct}% do mesmo tipo ${dominant[0]}, transformador mecânico declarado): lote determinístico primeiro, robô só no julgamento`
      : repetitive && !transform
        ? `demanda repetitiva (${totalPoints} pontos, ${pct}% ${dominant[0]}) sem transformador mecânico declarado: fatias com robô`
        : `demanda ${totalPoints < 80 ? 'pequena' : 'não repetitiva'} (${totalPoints} pontos${dominant ? `, tipo dominante ${pct}%${tied ? ' empatado' : ''}` : ''}): fatias com robô`,
    totalFiles: norm.length, totalPoints,
    dominantKind: dominant ? dominant[0] : null,
    dominantShare: Math.round(dominantShare * 1000) / 1000,
    phases: deterministic ? [
      'agrupar ocorrências por padrão estrutural e inferir o tipo pelo contexto (checker/AST), sem robô e sem prova candidato a candidato',
      'aplicar em lote por padrão com prova barata por lote (lint+tipos); isolar a quebra revertendo só as ocorrências atribuídas ao erro e tentar o próximo candidato',
      'seguimento por rodada: parar logo se rodada/passada não mantiver ganho, em vez de repetir candidatos',
      'passe determinístico do checker no restante: programa TS a partir dos tsconfig reais do alvo (app e testes), tipo contextual/parâmetro/ReturnType/chamadores, escada contextual → unknown → as unknown as T → helper local, descartando any/{}/erro; o resolvedor noLib não serve para inferência real',
      'provar o lote com lint + typecheck (app+testes); reverter só ocorrências cujo intervalo editado (ou o statement que o contém) sobrepõe diagnóstico novo, nunca a regra frágil de 3 linhas',
      'robô só no que sobrar, numa sessão aquecida com lista focal reduzida e guarda de orçamento; sem progresso numa rodada, parar e listar o resto para o selo humano',
      'prova completa uma vez no fechamento (lint total + tipos + suíte)',
    ] : [
      'fatias automáticas com robô e prova lint+tipos por fatia',
      'prova completa uma vez no fechamento (lint total + tipos + suíte)',
    ],
    budgetTokens: budget,
    guard: budget
      ? `seguimento por unidade do robô: projetar tokens totais por ponto de julgamento resolvido; parar logo se a projeção passar de ${budget} tokens`
      : 'sem parâmetro de tokens nomeado: sem guarda de projeção',
  };
  plan.digest = canonicalDigest(plan);
  return plan;
}

// Budget follow-up over ROBOT points only: deterministic points are
// near-free and must not dilute the projection. Stop when spend reaches
// the budget with work left, when meaningful spend resolves nothing, or
// when the projection passes the budget on a real sample (>=20 points
// AND >=5% of robot points, so neither a cold unit nor a huge demand's
// first 20 points can kill a healthy run; near-budget spend always
// stops regardless of sample). Invalid input stops loudly, never
// masquerades as "within budget".
export function budgetGuard(input = {}) {
  const spent = input.spentTokens;
  const resolved = input.robotResolvedPoints ?? input.resolvedPoints;
  const total = input.robotTotalPoints ?? input.totalPoints;
  const budget = input.budgetTokens;
  if (budget == null) return { stop: false, reason: 'sem parâmetro', projectedTokens: null };
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(spent) || spent < 0
    || !Number.isFinite(resolved) || resolved < 0 || !Number.isFinite(total) || total < 0
    || resolved > total) {
    return { stop: true, reason: 'entrada inválida da guarda: parar e corrigir a medição', projectedTokens: null };
  }
  if (resolved >= total && total > 0) return { stop: false, reason: 'pontos do robô resolvidos', projectedTokens: spent };
  if (spent >= budget) return { stop: true, reason: `gasto ${spent} alcançou o parâmetro ${budget} com trabalho restante`, projectedTokens: spent };
  if (resolved <= 0) {
    return spent > budget * 0.02
      ? { stop: true, reason: `gasto ${spent} sem progresso: parar logo`, projectedTokens: null }
      : { stop: false, reason: 'arranque frio dentro de 2% do parâmetro, seguir medindo', projectedTokens: null };
  }
  const projected = Math.round(spent + spent / resolved * (total - resolved));
  const sample = resolved >= 20 && resolved / total >= 0.05;
  if ((sample || spent > budget * 0.5) && projected > budget) {
    return { stop: true, reason: `projeção ${projected} tokens passa do parâmetro ${budget} (${resolved}/${total} pontos do robô, ${spent} gastos)`, projectedTokens: projected };
  }
  return { stop: false, reason: sample ? `projeção ${projected} dentro do parâmetro ${budget}` : 'amostra pequena, seguir medindo', projectedTokens: projected };
}

// Diagnostic-guided codemod (2027-01-01, after the aquecido arm):
// warm-up briefing did not teach the house to the robot; it edited the
// easy remainder and stalled/broke types on the hard part. The checker
// diagnostic itself reveals the expected type at the exact occurrence
// ("Type X is not assignable to type Y", "Argument of type X is not
// assignable to parameter of type Y", "Property 'p' does not exist on
// type Y"). Extract Y and reapply it as the candidate for the
// occurrence attributed to that error; iterate rounds with cheap proof
// per round. Returns null when the diagnostic reveals no usable type
// (never invent one; any/unknown/never and truncated types are not
// expected types worth applying).
export function expectedTypeFromDiagnostic(message) {
  if (typeof message !== 'string' || !message) return null;
  const msg = message.replace(/\s+/g, ' ').trim();
  const patterns = [
    /is not assignable to parameter of type '([^']+)'/,
    /is not assignable to type '([^']+)'/,
    /does not exist on type '([^']+)'/,
    /is missing in type '[^']+' but required in type '([^']+)'/,
    /has no call signatures[^']*'([^']+)'/,
  ];
  for (const re of patterns) {
    const m = msg.match(re);
    if (!m) continue;
    const t = m[1].trim();
    if (!t || t.length > 160) return null;
    if (/^(any|unknown|never|object|undefined|null|\{\})$/.test(t)) return null;
    if (/\bany\b/.test(t) || t.includes('...') || t.includes('import(')) return null;
    return t;
  }
  return null;
}

// Follow-up for the diagnostic codemod: it spends wall time, not robot
// tokens, so inefficiency shows as low gain per round or projected
// time past the named parameter. Stop at the first suspicion, as
// Rafael ordered: a round keeping under 5% of what remained (with a
// real remainder), two consecutive low rounds, elapsed past budget,
// or a round that produced no new expected type at all. Invalid input
// stops loudly.
export function codemodGuard(input = {}) {
  const kept = input.keptThisRound;
  const remainingBefore = input.remainingBefore;
  const elapsedMs = input.elapsedMs ?? 0;
  const budgetMs = input.budgetMs ?? null;
  const newTypes = input.newExpectedTypes ?? null;
  if (!Number.isFinite(kept) || kept < 0 || !Number.isFinite(remainingBefore) || remainingBefore < 0
    || !Number.isFinite(elapsedMs) || elapsedMs < 0
    || (budgetMs != null && (!Number.isFinite(budgetMs) || budgetMs <= 0))) {
    return { stop: true, reason: 'entrada inválida da guarda do codemod: parar e corrigir a medição' };
  }
  if (remainingBefore === 0) return { stop: false, reason: 'nada restante' };
  if (budgetMs != null && elapsedMs >= budgetMs) {
    return { stop: true, reason: `tempo ${Math.round(elapsedMs / 1000)}s alcançou o parâmetro ${Math.round(budgetMs / 1000)}s com restante` };
  }
  if (newTypes === 0) {
    return { stop: true, reason: 'diagnóstico não revelou tipo esperado novo nesta rodada: parar, não insistir no escuro' };
  }
  const gain = kept / remainingBefore;
  if (remainingBefore >= 20 && gain < 0.05) {
    return { stop: true, reason: `ganho baixo: ${kept} de ${remainingBefore} restantes (${Math.round(gain * 100)}%) nesta rodada: suspeita de ineficiência, parar logo` };
  }
  if (budgetMs != null && kept > 0) {
    const projectedMs = elapsedMs + (elapsedMs / Math.max(kept, 1)) * (remainingBefore - kept);
    if (remainingBefore >= 20 && projectedMs > budgetMs * 2) {
      return { stop: true, reason: `projeção de tempo ${Math.round(projectedMs / 1000)}s passa de 2x o parâmetro ${Math.round(budgetMs / 1000)}s: parar logo` };
    }
  }
  return { stop: false, reason: `ganho ${kept} de ${remainingBefore} restantes: seguir medindo` };
}

export function renderExecutionPlan(plan) {
  if (!plan) return 'Plano de execução: nenhum.';
  return [`Plano de execução (${plan.strategy}): ${plan.reason}`,
    ...plan.phases.map((p, i) => `- Fase ${i + 1}: ${p}`),
    `- Guarda: ${plan.guard}`].join('\n');
}
