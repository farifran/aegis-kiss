// Generic sweep engine. Demand type lives in the JSON: detector, optional
// deterministic pass, proof commands, budget. Lint is not hardcoded here.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { compareCodeUnits } from '../canonical_json.mjs';
import { budgetGuard, planSlices } from '../demand_slicing.mjs';
import { writeFileAtomicSafeSync } from '../safe_fs.mjs';
import {
  createTsProofSession,
  filterPointsByFiles,
  runDetector,
  runProofCommands,
} from './detectors.mjs';
import { runDeterministicPass } from './deterministic.mjs';
import { applyStructuredEdits, checkSweepIntegrity } from './integrity.mjs';
import {
  buildSweepMessages,
  createFakeRobot,
  createLiveRobot,
  parseRobotEdits,
  resolveRobotConfig,
} from './robot.mjs';

const DEFAULT_CONCURRENCY = 5;

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadDemand(demandPath) {
  if (typeof demandPath !== 'string' || !demandPath) throw new Error('demand_path_ausente');
  const demand = readJsonFile(demandPath);
  if (!demand || typeof demand !== 'object') throw new Error('demand_json_invalido');
  if (typeof demand.instruction !== 'string' || !demand.instruction.trim()) throw new Error('demand_instruction_ausente');
  if (!demand.detector || typeof demand.detector.kind !== 'string') throw new Error('demand_detector_ausente');
  return demand;
}

function relFromRoot(root, abs) {
  return relative(root, abs).split(sep).join('/');
}

function readProjectFile(root, rel) {
  return readFileSync(resolve(root, rel), 'utf8');
}

function writeProjectFile(root, rel, text) {
  writeFileAtomicSafeSync(resolve(root, rel), text, { repositoryRoot: root });
}

function importDeps(root, rel, known) {
  let text = '';
  try { text = readProjectFile(root, rel); } catch { return []; }
  const dir = dirname(rel);
  const deps = [];
  const re = /from\s+['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(text))) {
    const raw = `${dir === '.' ? '' : `${dir}/`}${m[1]}`.replace(/\/\.\//g, '/');
    const candidates = [raw, `${raw}.ts`, `${raw}.tsx`, `${raw}/index.ts`];
    for (const c of candidates) {
      const norm = c.replace(/\\/g, '/');
      if (known.has(norm)) deps.push(norm);
    }
  }
  return deps;
}

export function buildSweepUnits(root, points) {
  const byFile = new Map();
  for (const p of points || []) {
    if (!p?.file) continue;
    if (!byFile.has(p.file)) byFile.set(p.file, []);
    byFile.get(p.file).push(p);
  }
  const known = new Set(byFile.keys());
  const files = [...byFile.entries()].map(([path, pts]) => ({
    path,
    points: pts.length,
    deps: importDeps(root, path, known),
  }));
  // planSlices treats non-positive limits as "use default", so wholeMax*
  // cannot be 0. 1/1 forces the large-demand path: one file per unit,
  // dependents still travel together.
  const plan = planSlices(files, {
    maxFilesPerSlice: 1,
    wholeMaxFiles: 1,
    wholeMaxPoints: 1,
    maxPointsPerSlice: 10_000,
  });
  const units = (plan.slices || []).map((slice) => ({
    files: slice.files,
    points: slice.files.flatMap((f) => byFile.get(f) || []),
    pointCount: slice.points,
  }));
  units.sort((a, b) => b.pointCount - a.pointCount || compareCodeUnits(a.files[0] || '', b.files[0] || ''));
  return units;
}

function extractLocalTypeContext(root, rel, content) {
  const dir = dirname(resolve(root, rel));
  const imports = [...String(content || '').matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]);
  const chunks = [];
  let total = 0;
  const seen = new Set();
  for (const imp of imports) {
    const clean = imp.replace(/\.(js|mjs|ts|tsx)$/, '');
    const candidates = [resolve(dir, `${clean}.ts`), resolve(dir, `${clean}.tsx`), resolve(dir, clean, 'index.ts')];
    const target = candidates.find((p) => existsSync(p) && !seen.has(p));
    if (!target) continue;
    seen.add(target);
    const txt = readFileSync(target, 'utf8');
    const picked = txt.split('\n').filter((line) => /^export\s+(interface|type|enum|async\s+function|function|const)\b/.test(line)).slice(0, 40);
    if (!picked.length) continue;
    const block = `// Types from ${relFromRoot(root, target)}\n${picked.join('\n')}`;
    if (total + block.length > 6000) break;
    chunks.push(block);
    total += block.length;
  }
  return chunks.join('\n\n');
}

function snapshotFiles(root, files) {
  const snap = new Map();
  for (const rel of files) snap.set(rel, readProjectFile(root, rel));
  return snap;
}

function restoreFiles(root, snap) {
  for (const [rel, text] of snap) writeProjectFile(root, rel, text);
}

function cheapProofDefault(root, unit, demand, detectFn, tsSession) {
  const detected = runDetector(root, demand.detector, detectFn);
  const unitPoints = filterPointsByFiles(detected.points, unit.files);
  let tscErrors = [];
  if (demand.proof?.cheap?.tsc !== false && tsSession?.ok) {
    tsSession.rebuild();
    tscErrors = tsSession.errorsForFiles(unit.files);
  }
  return {
    points: unitPoints,
    pointCount: unitPoints.length,
    tscErrors,
    ok: tscErrors.length === 0,
  };
}

async function runUnitAttempt({
  root, unit, demand, robot, originals, repair, reqTag,
}) {
  const file = unit.files[0];
  const content = originals.get(file);
  const messages = buildSweepMessages({
    instruction: demand.instruction,
    file,
    points: unit.points,
    content: repair ? readProjectFile(root, file) : content,
    typeContext: extractLocalTypeContext(root, file, content),
    repair,
  });
  const resp = await robot.complete(messages, reqTag);
  const edits = parseRobotEdits(resp.content);
  const base = repair ? readProjectFile(root, file) : content;
  const applied = applyStructuredEdits(base, edits);
  const violation = checkSweepIntegrity(file, originals.get(file), applied.content);
  return { resp, edits, applied, violation, messages };
}

export async function runSweep({
  demand,
  root,
  noRobot = false,
  robotMode = null,
  robot = null,
  detect = null,
  proveCheap = null,
  proveFull = null,
  runDeterministic = null,
  env = process.env,
  now = () => Date.now(),
} = {}) {
  if (!demand || !root) throw new Error('sweep_entrada_invalida');
  const t0 = now();
  const stages = {};
  const mark = (name, started, extra = {}) => {
    stages[name] = { elapsedMs: now() - started, ...extra };
  };

  let t = now();
  const beforeDet = runDetector(root, demand.detector, detect);
  mark('detectBefore', t, { points: beforeDet.points.length, ok: beforeDet.ok !== false });

  let deterministic = { skipped: true, elapsedMs: 0 };
  if (demand.deterministicPass?.kind) {
    t = now();
    deterministic = typeof runDeterministic === 'function'
      ? await runDeterministic(root, demand.deterministicPass)
      : runDeterministicPass(root, demand.deterministicPass, { suite: false });
    mark('deterministic', t, {
      ok: deterministic.ok !== false,
      skipped: !!deterministic.skipped,
      spawned: !!deterministic.spawned,
      heapMb: deterministic.heapMb,
      origin: deterministic.origin || demand.deterministicPass.origin || null,
    });
  }

  t = now();
  const afterDet = runDetector(root, demand.detector, detect);
  mark('detectAfterDeterministic', t, { points: afterDet.points.length });

  const robotStats = {
    calls: 0, tokens: 0, promptTokens: 0, completionTokens: 0,
    cachedTokens: 0, reasoningTokens: 0, allowanceUsd: 0, listCostUsd: 0, cashUsd: 0,
  };
  const unitResults = [];
  let stoppedReason = noRobot || robotMode === 'none' ? 'no_robot' : null;
  let resolvedPoints = 0;
  const robotTotal = afterDet.points.length;
  const budgetTokens = demand.budget?.tokens;
  const allowanceCap = demand.budget?.allowanceUsd;
  const wallMs = demand.budget?.wallMs;
  const noProgressLimit = demand.budget?.noProgressWaves ?? 2;
  const concurrency = Number.isFinite(demand.concurrency) && demand.concurrency > 0
    ? demand.concurrency : DEFAULT_CONCURRENCY;

  const useRobot = !noRobot && robotMode !== 'none' && robotMode !== 'fake-skip';
  let liveRobot = robot;
  if (useRobot && !liveRobot) {
    if (robotMode === 'fake') liveRobot = createFakeRobot([]);
    else {
      const cfg = resolveRobotConfig(demand.robot || {}, env);
      liveRobot = createLiveRobot(cfg);
    }
  }

  const tsSession = (!detect && demand.proof?.cheap?.tsc !== false) ? createTsProofSession(root) : { ok: false };

  if (useRobot && liveRobot) {
    t = now();
    const units = buildSweepUnits(root, afterDet.points);
    let consecutiveNoProgress = 0;
    for (let i = 0; i < units.length; i += concurrency) {
      if (wallMs && (now() - t0) >= wallMs) {
        stoppedReason = `wall_time_budget_reached (${Math.round((now() - t0) / 1000)}s)`;
        break;
      }
      if (allowanceCap != null && robotStats.allowanceUsd >= allowanceCap) {
        stoppedReason = `allowance_cap_reached ($${robotStats.allowanceUsd.toFixed(6)})`;
        break;
      }
      const guard = budgetGuard({
        spentTokens: robotStats.tokens,
        robotResolvedPoints: resolvedPoints,
        robotTotalPoints: robotTotal,
        budgetTokens,
      });
      if (guard.stop) {
        stoppedReason = `budgetGuard: ${guard.reason}`;
        break;
      }
      if (consecutiveNoProgress >= noProgressLimit) {
        stoppedReason = `${noProgressLimit}_consecutive_units_no_progress`;
        break;
      }

      const wave = units.slice(i, i + concurrency);
      let waveFixed = 0;
      const waveOut = await Promise.all(wave.map(async (unit, idx) => {
        const originals = snapshotFiles(root, unit.files);
        const beforeCount = unit.points.length;
        try {
          let appliedAny = false;
          let violation = null;
          for (const file of unit.files) {
            const fileUnit = { files: [file], points: unit.points.filter((p) => p.file === file) };
            const first = await runUnitAttempt({
              root, unit: fileUnit, demand, robot: liveRobot, originals, repair: null, reqTag: `w${i}_u${idx}_a1_${file}`,
            });
            robotStats.calls += 1;
            robotStats.tokens += first.resp.totalTokens || 0;
            robotStats.promptTokens += first.resp.promptTokens || 0;
            robotStats.completionTokens += first.resp.completionTokens || 0;
            robotStats.cachedTokens += first.resp.cachedTokens || 0;
            robotStats.reasoningTokens += first.resp.reasoningTokens || 0;
            robotStats.allowanceUsd += first.resp.allowanceUsd || 0;
            robotStats.listCostUsd += first.resp.listCostUsd || 0;
            robotStats.cashUsd += first.resp.cashUsd || 0;
            if (first.violation) { violation = first.violation; break; }
            if (first.applied.applied > 0) {
              writeProjectFile(root, file, first.applied.content);
              appliedAny = true;
            }
          }
          if (violation) {
            restoreFiles(root, originals);
            return { unit, beforeCount, status: `integrity:${violation}`, after: beforeCount, fixed: 0 };
          }
          if (!appliedAny) {
            return { unit, beforeCount, status: 'no_edits_applied', after: beforeCount, fixed: 0 };
          }

          const cheap = typeof proveCheap === 'function'
            ? await proveCheap(root, unit, demand)
            : cheapProofDefault(root, unit, demand, detect, tsSession);
          const progressed = cheap.ok && cheap.pointCount < beforeCount;
          if (progressed) {
            return { unit, beforeCount, status: 'kept', after: cheap.pointCount, fixed: beforeCount - cheap.pointCount };
          }

          const repairCtx = [
            cheap.tscErrors?.length ? `Type errors:\n${cheap.tscErrors.slice(0, 20).map((e) => `${e.file}:${e.line} ${e.type} ${e.message}`).join('\n')}` : '',
            `Remaining points: ${cheap.pointCount} (before ${beforeCount})`,
          ].filter(Boolean).join('\n');
          let repaired = false;
          for (const file of unit.files) {
            const fileUnit = { files: [file], points: unit.points.filter((p) => p.file === file) };
            const second = await runUnitAttempt({
              root, unit: fileUnit, demand, robot: liveRobot, originals, repair: repairCtx, reqTag: `w${i}_u${idx}_a2_${file}`,
            });
            robotStats.calls += 1;
            robotStats.tokens += second.resp.totalTokens || 0;
            robotStats.promptTokens += second.resp.promptTokens || 0;
            robotStats.completionTokens += second.resp.completionTokens || 0;
            robotStats.allowanceUsd += second.resp.allowanceUsd || 0;
            if (!second.violation && second.applied.applied > 0) {
              writeProjectFile(root, file, second.applied.content);
              repaired = true;
            }
          }
          if (repaired) {
            const cheap2 = typeof proveCheap === 'function'
              ? await proveCheap(root, unit, demand)
              : cheapProofDefault(root, unit, demand, detect, tsSession);
            if (cheap2.ok && cheap2.pointCount < beforeCount) {
              return {
                unit, beforeCount, status: 'kept_after_repair',
                after: cheap2.pointCount, fixed: beforeCount - cheap2.pointCount,
              };
            }
          }
          restoreFiles(root, originals);
          return {
            unit, beforeCount, status: cheap.ok ? 'reverted:no_progress' : 'reverted:proof',
            after: beforeCount, fixed: 0,
          };
        } catch (err) {
          restoreFiles(root, originals);
          return { unit, beforeCount, status: `error:${String(err.message || err)}`, after: beforeCount, fixed: 0 };
        }
      }));

      for (const item of waveOut) {
        unitResults.push({
          files: item.unit.files, before: item.beforeCount, after: item.after,
          fixed: item.fixed, status: item.status,
        });
        resolvedPoints += item.fixed;
        waveFixed += item.fixed;
      }
      if (waveFixed === 0) consecutiveNoProgress += 1;
      else consecutiveNoProgress = 0;
    }
    if (!stoppedReason) stoppedReason = 'completed_all_units';
    mark('robot', t, { ...robotStats, resolvedPoints, units: units.length, stoppedReason });
  }

  t = now();
  const afterRobot = runDetector(root, demand.detector, detect);
  mark('detectAfterRobot', t, { points: afterRobot.points.length });

  t = now();
  const full = typeof proveFull === 'function'
    ? await proveFull(root, demand)
    : runProofCommands(root, demand.proof?.full || []);
  mark('fullProof', t, { ok: full.ok !== false });

  const elapsedMs = now() - t0;
  return {
    ok: full.ok !== false,
    demandId: demand.id || null,
    detector: demand.detector.kind,
    deterministicPass: demand.deterministicPass?.kind || null,
    points: {
      beforeDeterministic: beforeDet.points.length,
      afterDeterministic: afterDet.points.length,
      afterRobot: afterRobot.points.length,
    },
    deterministic,
    robot: { ...robotStats, resolvedPoints, stoppedReason, units: unitResults },
    proof: full,
    stages,
    elapsedMs,
    remaining: afterRobot.points,
  };
}
