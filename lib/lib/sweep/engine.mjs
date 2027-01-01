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
import { applyStructuredEdits, checkSweepIntegrity, countNonNullAssertions } from './integrity.mjs';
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
  const watch = [...new Set([...(unit.files || []), ...filesDependingOn(root, unit.files)])];
  let tscErrors = [];
  if (demand.proof?.cheap?.tsc !== false && tsSession?.ok) {
    tsSession.rebuild();
    tscErrors = tsSession.errorsForFiles(watch);
  }
  const attributed = attributeProofErrors(tscErrors, unit.files, root);
  return {
    points: unitPoints,
    pointCount: unitPoints.length,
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

  if (useRobot && liveRobot) {
    t = now();
    try {
    const units = buildSweepUnits(root, afterDet.points);
    let consecutiveNoProgress = 0;
    let cursor = 0;
    let waveIndex = 0;
    while (cursor < units.length) {
      const i = waveIndex;
      if (wallMs && (now() - t0) >= wallMs) {
        stoppedReason = `wall_time_budget_reached (${Math.round((now() - t0) / 1000)}s)`;
        break;
      }
      if (allowanceCap !== null && allowanceCap !== undefined && robotStats.allowanceUsd >= allowanceCap) {
        stoppedReason = `allowance_cap_reached ($${robotStats.allowanceUsd.toFixed(6)})`;
        break;
      }
      // Isolation of a previous wave must finish before "no progress" counts.
      const guard = budgetGuard({
        spentTokens: robotStats.tokens,
        robotResolvedPoints: resolvedPoints,
        robotTotalPoints: robotTotal,
        budgetTokens,
      });
      if (guard.stop && resolvedPoints > 0) {
        stoppedReason = `budgetGuard: ${guard.reason}`;
        break;
      }
      if (guard.stop && resolvedPoints <= 0 && robotStats.calls > 0 && consecutiveNoProgress >= 1) {
        stoppedReason = `budgetGuard: ${guard.reason}`;
        break;
      }
      if (consecutiveNoProgress >= noProgressLimit) {
        stoppedReason = `${noProgressLimit}_consecutive_units_no_progress`;
        break;
      }

      const wave = [];
      const waveFilesSeen = new Set();
      while (cursor < units.length && wave.length < concurrency) {
        const next = units[cursor];
        if (next.files.some((f) => waveFilesSeen.has(f))) break;
        wave.push(next);
        for (const f of next.files) waveFilesSeen.add(f);
        cursor += 1;
      }
      waveIndex += 1;
      let waveFixed = 0;
      const waveFiles = [...new Set(wave.flatMap((u) => u.files))];
      const waveSnap = snapshotFiles(root, waveFiles);
      const pending = [];

      const requested = await Promise.all(wave.map(async (unit, idx) => {
        const originals = snapshotFiles(root, unit.files);
        const responses = [];
        try {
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
            responses.push({ file, first, originals });
          }
          return { unit, idx, originals, responses, error: null };
        } catch (err) {
          return { unit, idx, originals, responses, error: err };
        }
      }));

      const applyResponse = (item) => {
        let appliedAny = false;
        for (const row of item.responses) {
          if (row.first.violation) {
            if (row.first.violation === 'sanitization_mechanism_changed' || row.first.violation === 'security_code_changed') {
              humanReview.push({
                file: row.file, reason: row.first.violation, status: 'rejected_needs_human_review',
              });
            }
            return { appliedAny: false, violation: row.first.violation };
          }
          if (row.first.applied.applied > 0) {
            const current = readProjectFile(root, row.file);
            const baseline = row.originals.get(row.file);
            if (current === baseline) writeProjectFile(root, row.file, row.first.applied.content);
            else {
              const again = applyStructuredEdits(current, row.first.edits);
              if (again.applied > 0) writeProjectFile(root, row.file, again.content);
            }
            appliedAny = true;
          }
        }
        return { appliedAny, violation: null };
      };

      // Apply the whole wave, then isolate file by file if the joint proof fails.
      restoreFiles(root, waveSnap);
      for (const item of requested) applyResponse(item);
      const waveUnit = { files: waveFiles, points: wave.flatMap((u) => u.points) };
      const waveProof = typeof proveCheap === 'function'
        ? await proveCheap(root, waveUnit, demand)
        : cheapProofDefault(root, waveUnit, demand, detect, tsSession);
      const waveBefore = wave.reduce((s, u) => s + u.points.length, 0);
      const waveRejected = requested.some((item) => item.error || item.responses.some((row) => row.first?.violation));
      const waveJointOk = !waveRejected && waveProof.ok && waveProof.pointCount < waveBefore;

      const isolateFile = async (item, file) => {
        const fileUnit = { files: [file], points: item.unit.points.filter((p) => p.file === file) };
        const beforeCount = fileUnit.points.length;
        const row = item.responses.find((r) => r.file === file);
        restoreFiles(root, new Map([[file, item.originals.get(file)]]));
        if (!row) return { file, beforeCount, after: beforeCount, fixed: 0, status: 'no_edits_applied' };
        if (row.first.violation) {
          if (row.first.violation === 'sanitization_mechanism_changed' || row.first.violation === 'security_code_changed'
            || row.first.violation === 'added_non_null_assertion') {
            humanReview.push({ file, reason: row.first.violation, status: 'rejected_needs_human_review' });
          }
          return { file, beforeCount, after: beforeCount, fixed: 0, status: `integrity:${row.first.violation}` };
        }
        if (!(row.first.applied.applied > 0)) {
          return { file, beforeCount, after: beforeCount, fixed: 0, status: 'no_edits_applied' };
        }
        writeProjectFile(root, file, row.first.applied.content);
        const cheap = typeof proveCheap === 'function'
          ? await proveCheap(root, fileUnit, demand)
          : cheapProofDefault(root, fileUnit, demand, detect, tsSession);
        if (cheap.ok && cheap.pointCount < beforeCount) {
          return { file, beforeCount, after: cheap.pointCount, fixed: beforeCount - cheap.pointCount, status: 'kept' };
        }
        const repairCtx = [
          cheap.tscErrors?.length ? `Type errors:\n${formatProofErrors(cheap.tscErrors)}` : '',
          `Remaining points: ${cheap.pointCount} (before ${beforeCount})`,
        ].filter(Boolean).join('\n');
        let second;
        try {
          second = await runUnitAttempt({
            root, unit: fileUnit, demand, robot: liveRobot, originals: item.originals, repair: repairCtx, reqTag: `w${i}_u${item.idx}_a2_${file}`,
          });
        } catch (err) {
          writeProjectFile(root, file, item.originals.get(file));
          return { file, beforeCount, after: beforeCount, fixed: 0, status: `error:${String(err.message || err)}` };
        }
        robotStats.calls += 1;
        robotStats.tokens += second.resp.totalTokens || 0;
        robotStats.promptTokens += second.resp.promptTokens || 0;
        robotStats.completionTokens += second.resp.completionTokens || 0;
        robotStats.allowanceUsd += second.resp.allowanceUsd || 0;
        if (second.violation === 'sanitization_mechanism_changed' || second.violation === 'security_code_changed'
          || second.violation === 'added_non_null_assertion') {
          humanReview.push({ file, reason: second.violation, status: 'rejected_needs_human_review' });
        }
        if (!second.violation && second.applied.applied > 0) {
          writeProjectFile(root, file, second.applied.content);
          const cheap2 = typeof proveCheap === 'function'
            ? await proveCheap(root, fileUnit, demand)
            : cheapProofDefault(root, fileUnit, demand, detect, tsSession);
          if (cheap2.ok && cheap2.pointCount < beforeCount) {
            return {
              file, beforeCount, after: cheap2.pointCount, fixed: beforeCount - cheap2.pointCount, status: 'kept_after_repair',
            };
          }
        }
        writeProjectFile(root, file, item.originals.get(file));
        return {
          file, beforeCount, after: beforeCount, fixed: 0,
          status: cheap.ok ? 'reverted:no_progress' : 'reverted:proof',
        };
      };

      const isolateOne = async (item) => {
        const beforeCount = item.unit.points.length;
        if (item.error) {
          restoreFiles(root, item.originals);
          return { unit: item.unit, beforeCount, status: `error:${String(item.error.message || item.error)}`, after: beforeCount, fixed: 0 };
        }
        restoreFiles(root, item.originals);
        const fileOut = [];
        const keptContent = new Map();
        for (const file of item.unit.files) {
          restoreFiles(root, item.originals);
          const result = await isolateFile(item, file);
          if (result.fixed > 0) keptContent.set(file, readProjectFile(root, file));
          else writeProjectFile(root, file, item.originals.get(file));
          fileOut.push(result);
        }
        restoreFiles(root, item.originals);
        for (const [keptFile, text] of keptContent) writeProjectFile(root, keptFile, text);
        // fileOut already collected
        const fixed = fileOut.reduce((s, f) => s + f.fixed, 0);
        const after = fileOut.reduce((s, f) => s + f.after, 0);
        const kept = fileOut.filter((f) => f.fixed > 0);
        const status = kept.length === fileOut.length && kept.length
          ? (kept.every((f) => f.status === 'kept_after_repair') ? 'kept_after_repair' : 'kept')
          : (kept.length ? 'kept_partial' : (fileOut[0]?.status || 'reverted:proof'));
        return { unit: item.unit, beforeCount, after, fixed, status, filesDetail: fileOut };
      };

      let waveOut;
      if (waveJointOk) {
        waveOut = [];
        for (const item of requested) {
          const beforeCount = item.unit.points.length;
          const cheap = typeof proveCheap === 'function'
            ? await proveCheap(root, item.unit, demand)
            : cheapProofDefault(root, item.unit, demand, detect, tsSession);
          waveOut.push({
            unit: item.unit, beforeCount,
            status: 'kept',
            after: cheap.pointCount,
            fixed: Math.max(0, beforeCount - cheap.pointCount),
          });
        }
      } else {
        restoreFiles(root, waveSnap);
        waveOut = [];
        const sameFile = new Set();
        for (const item of requested) {
          const fileKey = item.unit.files.join('\0');
          if (sameFile.has(fileKey)) {
            // Same file subunits apply sequentially on the kept prefix.
            waveOut.push(await isolateOne({ ...item, originals: snapshotFiles(root, item.unit.files) }));
          } else {
            sameFile.add(fileKey);
            waveOut.push(await isolateOne(item));
          }
        }
      }

      for (const item of waveOut) {
        unitResults.push({
          files: item.unit.files, before: item.beforeCount, after: item.after,
          fixed: item.fixed, status: item.status, subunit: item.unit.subunit || null,
        });
        resolvedPoints += item.fixed;
        waveFixed += item.fixed;
      }
      pending.length = 0;
      if (waveFixed === 0) consecutiveNoProgress += 1;
      else consecutiveNoProgress = 0;
    }
    if (!stoppedReason) stoppedReason = 'completed_all_units';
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
    mark('detectAfterRobot', t, { points: afterRobot.points.length });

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
