// Generic sweep engine. Demand type lives in the JSON: detector, optional
// deterministic pass, proof commands, budget. Lint is not hardcoded here.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
import { applyStructuredEdits, checkSweepIntegrity, countAsUnknownAs, countNonNullAssertions } from './integrity.mjs';
import {
  buildSweepMessages,
  createFakeRobot,
  createLiveRobot,
  parseRobotEdits,
  resolveRobotConfig,
} from './robot.mjs';

const DEFAULT_CONCURRENCY = 5;
export const MAX_POINTS_PER_SUBUNIT = 8;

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
    const raw = `${dir === '.' ? '' : `${dir}/`}${m[1]}`.replace(/\/\.\//g, '/').replace(/^\.\//, '');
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
  const units = [];
  for (const slice of plan.slices || []) {
    // Dependent files stay related for proof, but a large file is still
    // split even when planSlices grouped it with importers. cloud.ts with
    // 22 points must not travel as one robot unit.
    for (const file of slice.files) {
      const filePoints = byFile.get(file) || [];
      if (filePoints.length > MAX_POINTS_PER_SUBUNIT) {
        for (const sub of splitPointsIntoSubunits(file, filePoints)) {
          units.push({ ...sub, group: slice.files });
        }
      } else {
        units.push({
          files: [file],
          points: filePoints,
          pointCount: filePoints.length,
          group: slice.files,
        });
      }
    }
  }
  units.sort((a, b) => b.pointCount - a.pointCount || compareCodeUnits(a.files[0] || '', b.files[0] || ''));
  return units;
}

export function splitPointsIntoSubunits(file, points, maxPoints = MAX_POINTS_PER_SUBUNIT) {
  const sorted = [...(points || [])].sort((a, b) => (a.line - b.line) || (a.column - b.column));
  const out = [];
  for (let i = 0; i < sorted.length; i += maxPoints) {
    const chunk = sorted.slice(i, i + maxPoints);
    out.push({
      files: [file],
      points: chunk,
      pointCount: chunk.length,
      lineStart: chunk[0]?.line || 1,
      lineEnd: chunk[chunk.length - 1]?.line || 1,
      subunit: { index: out.length + 1, total: Math.ceil(sorted.length / maxPoints) },
    });
  }
  return out;
}

function listProjectSources(root) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      const abs = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(entry.name)) out.push(relFromRoot(root, abs));
    }
  };
  walk(root);
  return out;
}

export function filesDependingOn(root, editedFiles) {
  const edited = new Set(editedFiles || []);
  const dependents = new Set();
  for (const rel of listProjectSources(root)) {
    if (edited.has(rel)) continue;
    let text = '';
    try { text = readProjectFile(root, rel); } catch { continue; }
    const dir = dirname(rel);
    const re = /from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(text))) {
      const raw = `${dir === '.' ? '' : `${dir}/`}${m[1]}`.replace(/\/\.\//g, '/').replace(/^\.\//, '');
      const candidates = [raw, `${raw}.ts`, `${raw}.tsx`, `${raw}/index.ts`];
      if (candidates.some((c) => edited.has(c.replace(/\\/g, '/')))) dependents.add(rel);
    }
  }
  return [...dependents].sort(compareCodeUnits);
}

export function attributeProofErrors(errors, editedFiles, root) {
  const edited = [...(editedFiles || [])];
  const attributed = [];
  for (const err of errors || []) {
    const file = err?.file;
    let cause = edited.includes(file) ? file : null;
    if (!cause && file && root) {
      const deps = filesDependingOn(root, edited);
      if (deps.includes(file)) {
        const importers = edited.filter((ed) => filesDependingOn(root, [ed]).includes(file));
        cause = importers[0] || edited[0] || file;
      }
    }
    attributed.push({ ...err, attributedTo: cause || file || edited[0] || null });
  }
  return attributed;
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
    const picked = txt.split('\n').filter((line) => /^export\s+(interface|type|enum|async\s+function|function|const|class)\b/.test(line)).slice(0, 60);
    if (!picked.length) continue;
    const block = `// Types from ${relFromRoot(root, target)}\n${picked.join('\n')}`;
    if (total + block.length > 6000) break;
    chunks.push(block);
    total += block.length;
  }
  const callers = filesDependingOn(root, [rel]).slice(0, 6);
  for (const caller of callers) {
    let txt = '';
    try { txt = readProjectFile(root, caller); } catch { continue; }
    const hits = txt.split('\n').filter((line) => line.includes(rel.split('/').pop().replace(/\.tsx?$/, ''))).slice(0, 8);
    if (!hits.length) continue;
    const block = `// Callers in ${caller}\n${hits.join('\n')}`;
    if (total + block.length > 9000) break;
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

function pointsInUnit(points, unit) {
  const files = new Set(unit.files || []);
  const scoped = (points || []).filter((p) => files.has(p.file));
  if (!Number.isFinite(unit.lineStart) || !Number.isFinite(unit.lineEnd)) return scoped;
  return scoped.filter((p) => p.line >= unit.lineStart && p.line <= unit.lineEnd);
}

function cheapProofDefault(root, unit, demand, detectFn, tsSession) {
  const watch = [...new Set([...(unit.files || []), ...filesDependingOn(root, unit.files)])];
  const detector = {
    ...demand.detector,
    options: { ...(demand.detector?.options || {}), files: demand.detector?.kind === 'eslint' ? watch : demand.detector?.options?.files },
  };
  const detected = runDetector(root, detector, detectFn);
  const filePoints = filterPointsByFiles(detected.points, unit.files);
  const unitPoints = pointsInUnit(detected.points, unit);
  let tscErrors = [];
  if (demand.proof?.cheap?.tsc !== false && tsSession?.ok) {
    tsSession.rebuild();
    tscErrors = tsSession.errorsForFiles(watch);
  }
  const attributed = attributeProofErrors(tscErrors, unit.files, root);
  return {
    points: unitPoints,
    pointCount: unitPoints.length,
    filePointCount: filePoints.length,
    tscErrors: attributed,
    ok: attributed.length === 0,
  };
}

function formatProofErrors(errors) {
  return (errors || []).slice(0, 30).map((e) => {
    const where = e.attributedTo && e.attributedTo !== e.file
      ? `${e.file} (caused by ${e.attributedTo})`
      : (e.file || '');
    return `${where}:${e.line || 1} ${e.type || ''} ${e.message || ''}`.trim();
  }).join('\n');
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
  const violation = checkSweepIntegrity(file, originals.get(file), applied.content, {
    forbidNonNullAssertion: demand.forbidNonNullAssertion === true || demand.detector?.kind === 'tsc',
  });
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
  const humanReview = [];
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

  const bangBaseline = snapshotNonNullCounts(root, afterDet.points);
  const unknownBaseline = snapshotUnknownCounts(root, afterDet.points);

  const callLatenciesMs = [];
  const recordCall = (resp) => {
    robotStats.calls += 1;
    robotStats.tokens += resp.totalTokens || 0;
    robotStats.promptTokens += resp.promptTokens || 0;
    robotStats.completionTokens += resp.completionTokens || 0;
    robotStats.cachedTokens += resp.cachedTokens || 0;
    robotStats.reasoningTokens += resp.reasoningTokens || 0;
    robotStats.allowanceUsd += resp.allowanceUsd || 0;
    robotStats.listCostUsd += resp.listCostUsd || 0;
    robotStats.cashUsd += resp.cashUsd || 0;
    if (Number.isFinite(resp.elapsedMs)) callLatenciesMs.push(resp.elapsedMs);
  };
  const noteReview = (entry) => {
    const key = `${entry.file || ''}|${entry.reason || ''}|${entry.status || ''}`;
    if (humanReview.some((h) => `${h.file || ''}|${h.reason || ''}|${h.status || ''}` === key)) return;
    humanReview.push(entry);
  };
  const budgetStop = () => {
    if (wallMs && (now() - t0) >= wallMs) return `wall_time_budget_reached (${Math.round((now() - t0) / 1000)}s)`;
    if (allowanceCap !== null && allowanceCap !== undefined && robotStats.allowanceUsd >= allowanceCap) {
      return `allowance_cap_reached ($${robotStats.allowanceUsd.toFixed(6)})`;
    }
    const guard = budgetGuard({
      spentTokens: robotStats.tokens,
      robotResolvedPoints: resolvedPoints,
      robotTotalPoints: robotTotal,
      budgetTokens,
    });
    if (guard.stop && (resolvedPoints > 0 || robotStats.calls > 0)) return `budgetGuard: ${guard.reason}`;
    const lat = callLatenciesMs.length ? Math.max(...callLatenciesMs) : 0;
    if (wallMs && lat > 0 && (now() - t0) + lat >= wallMs) {
      return `wall_time_budget_reached (${Math.round((now() - t0) / 1000)}s)`;
    }
    return null;
  };

  if (useRobot && liveRobot) {
    t = now();
    try {
      const units = buildSweepUnits(root, afterDet.points);
      const queue = units.map((unit, idx) => ({ unit, idx }));
      const busyFiles = new Set();
      let consecutiveNoProgress = 0;
      let active = 0;
      let proofChain = Promise.resolve();
      const withProofLock = (fn) => {
        const run = proofChain.then(fn, fn);
        proofChain = run.then(() => {}, () => {});
        return run;
      };

      const processUnit = async (item) => {
        const unit = item.unit;
        const file = unit.files[0];
        const originals = snapshotFiles(root, unit.files);
        const beforeCount = unit.points.length;
        const beforeFile = (() => {
          try { return readProjectFile(root, file); } catch { return ''; }
        })();
        let first;
        try {
          first = await runUnitAttempt({
            root, unit, demand, robot: liveRobot, originals, repair: null, reqTag: `u${item.idx}_a1`,
          });
        } catch (err) {
          return { unit, beforeCount, after: beforeCount, fixed: 0, status: `error:${String(err.message || err)}` };
        }
        recordCall(first.resp);
        if (first.violation) {
          noteReview({ file, reason: first.violation, status: 'rejected_needs_human_review' });
          return { unit, beforeCount, after: beforeCount, fixed: 0, status: `integrity:${first.violation}` };
        }
        if (!(first.applied.applied > 0)) {
          return { unit, beforeCount, after: beforeCount, fixed: 0, status: 'no_edits_applied' };
        }
        return withProofLock(async () => {
          const current = readProjectFile(root, file);
          if (current === originals.get(file)) writeProjectFile(root, file, first.applied.content);
          else {
            const again = applyStructuredEdits(current, first.edits);
            if (again.applied > 0) writeProjectFile(root, file, again.content);
          }
          const beforeProof = typeof proveCheap === 'function'
            ? await proveCheap(root, { ...unit, lineStart: undefined, lineEnd: undefined }, demand)
            : cheapProofDefault(root, { ...unit, lineStart: undefined, lineEnd: undefined }, demand, detect, tsSession);
          // beforeProof ran AFTER the write. Recompute baseline from the pre-edit snapshot.
          writeProjectFile(root, file, beforeFile || originals.get(file));
          const baseline = typeof proveCheap === 'function'
            ? await proveCheap(root, { ...unit, lineStart: undefined, lineEnd: undefined }, demand)
            : cheapProofDefault(root, { ...unit, lineStart: undefined, lineEnd: undefined }, demand, detect, tsSession);
          const fileBefore = baseline.filePointCount ?? baseline.pointCount;
          if (current === originals.get(file)) writeProjectFile(root, file, first.applied.content);
          else {
            const again = applyStructuredEdits(readProjectFile(root, file), first.edits);
            if (again.applied > 0) writeProjectFile(root, file, again.content);
          }
          const cheap = typeof proveCheap === 'function'
            ? await proveCheap(root, unit, demand)
            : cheapProofDefault(root, unit, demand, detect, tsSession);
          const fileAfter = cheap.filePointCount ?? cheap.pointCount;
          if (cheap.ok && fileAfter < fileBefore && cheap.pointCount <= beforeCount && fileAfter <= fileBefore) {
            if (fileAfter < fileBefore) {
              return { unit, beforeCount, after: cheap.pointCount, fixed: fileBefore - fileAfter, status: 'kept' };
            }
          }
          const repairCtx = [
            cheap.tscErrors?.length ? `Type errors:\n${formatProofErrors(cheap.tscErrors)}` : '',
            `Remaining points in subunit: ${cheap.pointCount} (before ${beforeCount})`,
            `File points after edit: ${fileAfter} (before ${fileBefore})`,
          ].filter(Boolean).join('\n');
          let second;
          try {
            second = await runUnitAttempt({
              root, unit, demand, robot: liveRobot, originals, repair: repairCtx, reqTag: `u${item.idx}_a2`,
            });
          } catch (err) {
            writeProjectFile(root, file, beforeFile || originals.get(file));
            return { unit, beforeCount, after: beforeCount, fixed: 0, status: `error:${String(err.message || err)}` };
          }
          recordCall(second.resp);
          if (second.violation) noteReview({ file, reason: second.violation, status: 'rejected_needs_human_review' });
          if (!second.violation && second.applied.applied > 0) {
            writeProjectFile(root, file, second.applied.content);
            const cheap2 = typeof proveCheap === 'function'
              ? await proveCheap(root, unit, demand)
              : cheapProofDefault(root, unit, demand, detect, tsSession);
            const fileAfter2 = cheap2.filePointCount ?? cheap2.pointCount;
            if (cheap2.ok && fileAfter2 < fileBefore) {
              return {
                unit, beforeCount, after: cheap2.pointCount, fixed: fileBefore - fileAfter2, status: 'kept_after_repair',
              };
            }
          }
          writeProjectFile(root, file, beforeFile || originals.get(file));
          return {
            unit, beforeCount, after: beforeCount, fixed: 0,
            status: cheap.ok ? 'reverted:no_progress' : 'reverted:proof',
            errors: cheap.tscErrors || [],
          };
        });
      };

      await new Promise((resolvePool) => {
        const pump = () => {
          if (queue.length === 0 && active === 0) { resolvePool(); return; }
          while (active < concurrency && queue.length) {
            const stop = budgetStop();
            if (stop) { stoppedReason = stop; queue.length = 0; break; }
            if (consecutiveNoProgress >= noProgressLimit) {
              stoppedReason = `${noProgressLimit}_consecutive_units_no_progress`;
              queue.length = 0;
              break;
            }
            const nextIdx = queue.findIndex((q) => !q.unit.files.some((f) => busyFiles.has(f)));
            if (nextIdx < 0) break;
            const item = queue.splice(nextIdx, 1)[0];
            for (const f of item.unit.files) busyFiles.add(f);
            active += 1;
            processUnit(item).then((result) => {
              unitResults.push({
                files: result.unit.files, before: result.beforeCount, after: result.after,
                fixed: result.fixed, status: result.status, subunit: result.unit.subunit || null,
                errors: result.errors || [],
              });
              resolvedPoints += result.fixed;
              if (result.fixed === 0) consecutiveNoProgress += 1;
              else consecutiveNoProgress = 0;
            }).catch((err) => {
              unitResults.push({
                files: item.unit.files, before: item.unit.points.length, after: item.unit.points.length,
                fixed: 0, status: `error:${String(err.message || err)}`,
              });
              consecutiveNoProgress += 1;
            }).finally(() => {
              for (const f of item.unit.files) busyFiles.delete(f);
              active -= 1;
              pump();
            });
          }
          if (queue.length === 0 && active === 0) resolvePool();
        };
        pump();
      });

      if (!stoppedReason) {
        const leftover = units.length - unitResults.length;
        if (wallMs && (now() - t0) >= wallMs) stoppedReason = `wall_time_budget_reached (${Math.round((now() - t0) / 1000)}s)`;
        else if (leftover > 0) stoppedReason = `stopped_with_${leftover}_units_left`;
        else stoppedReason = 'completed_all_units';
      }
      const sortedLat = [...callLatenciesMs].sort((a, b) => a - b);
      robotStats.callLatenciesMs = callLatenciesMs;
      robotStats.latencyMs = {
        count: sortedLat.length,
        max: sortedLat.length ? sortedLat[sortedLat.length - 1] : 0,
        p50: sortedLat.length ? sortedLat[Math.floor(sortedLat.length / 2)] : 0,
        mean: sortedLat.length ? Math.round(sortedLat.reduce((s, n) => s + n, 0) / sortedLat.length) : 0,
      };
      mark('robot', t, { ...robotStats, resolvedPoints, units: units.length, stoppedReason });
    } catch (err) {
      stoppedReason = `sweep_error:${String(err && err.message ? err.message : err)}`;
      mark('robot', t, { ...robotStats, resolvedPoints, stoppedReason });
    }
  }

  let sweepError = null;
  let afterRobot = afterDet;
  let full = { ok: false, results: [] };
  try {
    t = now();
    afterRobot = runDetector(root, demand.detector, detect);
    resolvedPoints = Math.max(0, afterDet.points.length - afterRobot.points.length);
    mark('detectAfterRobot', t, { points: afterRobot.points.length, resolvedPoints });

    t = now();
    full = typeof proveFull === 'function'
      ? await proveFull(root, demand)
      : runProofCommands(root, demand.proof?.full || []);
    mark('fullProof', t, { ok: full.ok !== false });
  } catch (err) {
    sweepError = String(err && err.message ? err.message : err);
    stoppedReason = stoppedReason || `sweep_error:${sweepError}`;
  }

  const addedBang = countAddedNonNullAssertions(root, bangBaseline);
  const bangThreshold = Number.isFinite(demand.nonNullAssertionReviewThreshold)
    ? demand.nonNullAssertionReviewThreshold : 0;
  if ((demand.forbidNonNullAssertion || demand.detector?.kind === 'tsc') && addedBang > bangThreshold) {
    humanReview.push({
      reason: 'added_non_null_assertion',
      count: addedBang,
      status: 'needs_human_review',
    });
  }
  const addedUnknown = countAddedUnknown(root, unknownBaseline);
  const unknownThreshold = Number.isFinite(demand.asUnknownAsReviewThreshold) ? demand.asUnknownAsReviewThreshold : 10;
  if (addedUnknown > unknownThreshold) {
    humanReview.push({
      reason: 'added_as_unknown_as',
      count: addedUnknown,
      status: 'needs_human_review',
    });
  }

  const elapsedMs = now() - t0;
  return {
    ok: !sweepError && full.ok !== false,
    error: sweepError,
    partial: !!sweepError,
    demandId: demand.id || null,
    detector: demand.detector.kind,
    deterministicPass: demand.deterministicPass?.kind || null,
    points: {
      beforeDeterministic: beforeDet.points.length,
      afterDeterministic: afterDet.points.length,
      afterRobot: afterRobot.points.length,
    },
    deterministic,
    robot: { ...robotStats, resolvedPoints, stoppedReason, units: unitResults, humanReview },
    proof: full,
    stages,
    elapsedMs,
    remaining: afterRobot.points,
  };
}

function snapshotUnknownCounts(root, points) {
  const counts = new Map();
  for (const rel of new Set((points || []).map((p) => p.file).filter(Boolean))) {
    try { counts.set(rel, countAsUnknownAs(readProjectFile(root, rel))); } catch { counts.set(rel, 0); }
  }
  return counts;
}

function countAddedUnknown(root, baseline) {
  let added = 0;
  for (const [rel, before] of baseline || []) {
    try {
      const nowCount = countAsUnknownAs(readProjectFile(root, rel));
      if (nowCount > before) added += nowCount - before;
    } catch { /* skip unreadable */ }
  }
  return added;
}

function snapshotNonNullCounts(root, points) {
  const counts = new Map();
  for (const rel of new Set((points || []).map((p) => p.file).filter(Boolean))) {
    try { counts.set(rel, countNonNullAssertions(readProjectFile(root, rel))); } catch { counts.set(rel, 0); }
  }
  return counts;
}

function countAddedNonNullAssertions(root, baseline) {
  let added = 0;
  for (const [rel, before] of baseline || []) {
    try {
      const now = countNonNullAssertions(readProjectFile(root, rel));
      if (now > before) added += now - before;
    } catch { /* skip unreadable */ }
  }
  return added;
}
