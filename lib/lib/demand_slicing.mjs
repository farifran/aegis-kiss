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

export function planSlices(files, limits = SLICE_LIMITS) {
  const norm = normFiles(files);
  const totalPoints = norm.reduce((s, f) => s + f.points, 0);
  const whole = norm.length <= limits.wholeMaxFiles && totalPoints <= limits.wholeMaxPoints;
  let slices;
  if (whole) {
    // A small demand staying whole is the design, never "oversized".
    slices = norm.length ? [{ files: norm.map((f) => f.path).sort(), points: totalPoints, oversized: false, oversizedReason: null }] : [];
  } else {
    slices = [];
    for (const comp of components(norm)) {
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
    kind: 'slice-plan', version: 1,
    automatic: !whole && slices.length > 1,
    reason: whole
      ? `demanda pequena (${norm.length} arquivos, ${totalPoints} pontos): sem fatiar`
      : slices.length > 1
        ? `demanda grande (${norm.length} arquivos, ${totalPoints} pontos): fatiada em ${slices.length} fatias independentes`
        : `demanda grande (${norm.length} arquivos, ${totalPoints} pontos) mas não fatiável sem separar dependências: vai junta, sinalizada`,
    totalFiles: norm.length, totalPoints,
    slices: slices.map((s, i) => ({ id: i + 1, ...s, proof: 'prova própria da fatia (lint/teste focal) antes de fechar' })),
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
    `- Fatia ${s.id}: ${s.files.length} arquivos, ${s.points} pontos${note(s)} — ${s.files.join(', ')}`);
  return [head, ...lines].join('\n');
}
