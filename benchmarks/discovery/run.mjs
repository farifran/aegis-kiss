#!/usr/bin/env node
// Benchmark read-only do Discovery: importa o harness atual SEM modificar arquivos
// do repo (não chama `./aegis brief`, não escreve .harness/runtime).
// Uso (na raiz do repo):
//   node benchmarks/discovery/run.mjs [--demand D-01] [--root .]
// Saída: JSON com métricas por demanda + agregado. Exit 0 (medição, não gate).
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { observeWorkspace } from '../../scripts/lib/workspace_observer.mjs';
import { buildDemandBrief, renderBriefMarkdown } from '../../scripts/lib/brief_renderer.mjs';
import { extractAstImports } from '../../scripts/lib/workspace_skeleton.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(process.argv.find((a) => a === '--root') ? process.argv[process.argv.indexOf('--root') + 1] : resolve(scriptDir, '../..'));
const onlyDemand = process.argv.find((a) => a === '--demand') ? process.argv[process.argv.indexOf('--demand') + 1] : null;

const demands = JSON.parse(readFileSync(resolve(scriptDir, 'demands.json'), 'utf8')).demands
  .filter((d) => !onlyDemand || d.id === onlyDemand);
if (demands.length === 0) throw new Error('no_demand_matched');

// Observação compartilhada (o CLI faz o mesmo: um observe, N briefs).
const tObserve0 = performance.now();
const workspaceObservation = observeWorkspace(repoRoot, {});
const observeMs = Math.round(performance.now() - tObserve0);

const observed = new Set(workspaceObservation.discovery.files.map((f) => f.path));
const symbolKindByKey = new Map();
for (const s of workspaceObservation.discovery.workspaceSkeleton?.symbols ?? []) {
  const key = `${s.path}\0${s.name}`;
  if (!symbolKindByKey.has(key)) symbolKindByKey.set(key, s.kind);
}
function resolveLocal(from, spec) {
  if (!spec.startsWith('.')) return null;
  const base = posix.normalize(posix.join(posix.dirname(from), spec)).replace(/\.(js|mjs|cjs|ts|tsx)$/, '');
  return [`${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.js`]
    .find((c) => observed.has(c)) ?? null;
}
// Proxy ingênuo (sem barrel/aliases) — triagem apenas, NÃO é ground truth.
function isImportUnlinked(symbol, definedIn, location) {
  const fp = location.replace(/:L\d+$/, '');
  const text = workspaceObservation.sourceBytesByPath.get(fp)?.toString('utf8');
  if (text === undefined) return true;
  return !extractAstImports(fp, text).some((i) => resolveLocal(fp, i.specifier) === definedIn && i.names.includes(symbol));
}

function callerMap(brief) {
  const map = new Map();
  for (const c of brief.directCallers) map.set(`${c.symbol}<>DELIM<>${c.definedIn}`, new Set(c.locations));
  return map;
}

const rows = [];
for (const d of demands) {
  const t0 = performance.now();
  const brief = buildDemandBrief({
    repositoryRoot: repoRoot,
    intent: d.intent,
    workspaceObservation,
    explicitTargetPaths: d.explicitFiles ?? [],
  });
  const latencyMs = Math.round(performance.now() - t0);
  const md = renderBriefMarkdown(brief);
  const briefBytes = Buffer.byteLength(md, 'utf8');
  const callers = callerMap(brief);
  const excerpted = new Set(brief.coverage.excerptedPaths);

  const hasCaller = (symbol, definedIn, locations) =>
    locations.filter((l) => callers.get(`${symbol}<>DELIM<>${definedIn}`)?.has(l));
  const expectedHits = (d.expectedCallers ?? []).flatMap((e) => hasCaller(e.symbol, e.definedIn, e.locations).map((l) => `${e.symbol}@${l}`));
  const expectedTotal = (d.expectedCallers ?? []).reduce((a, e) => a + e.locations.length, 0);
  const forbiddenHits = (d.forbiddenCallers ?? []).flatMap((e) => hasCaller(e.symbol, e.definedIn, e.locations).map((l) => `${e.symbol}@${l}`));
  const expectedFileHits = d.expectedFiles.filter((f) => excerpted.has(f)).length;
  const recall = d.expectedFiles.length ? +(expectedFileHits / d.expectedFiles.length).toFixed(2) : null;
  const excerptPrecision = d.expectedFiles.length
    ? (brief.coverage.excerptedPaths.length > 0 ? +(expectedFileHits / brief.coverage.excerptedPaths.length).toFixed(2) : 0)
    : null;
  const forbiddenFileHitsList = (d.forbiddenFiles ?? []).filter((f) => excerpted.has(f));
  const testCallerLocations = brief.directCallers.flatMap((c) => c.locations).filter((l) => /\.test\.ts:L\d+$/.test(l)).length;
  const unlinked = [];
  for (const c of brief.directCallers) for (const l of c.locations) if (isImportUnlinked(c.symbol, c.definedIn, l)) unlinked.push(`${c.symbol}@${l}`);
  const definedInCounts = new Map();
  for (const c of brief.directCallers) definedInCounts.set(c.definedIn, (definedInCounts.get(c.definedIn) ?? 0) + 1);
  const hubMaxShare = brief.directCallers.length ? Math.max(...definedInCounts.values()) / brief.directCallers.length : 0;
  const securityFound = (d.securityFiles ?? []).filter((f) => excerpted.has(f)).length;
  const topoEntries = brief.topography ? Object.entries(brief.topography) : [];
  const topographyFiles = topoEntries.length;
  const topographySymbols = topoEntries.reduce((a, [, names]) => a + names.length, 0);
  const topoFnClassCount = topoEntries.reduce((a, [fp, names]) => (
    a + names.filter((n) => {
      const k = symbolKindByKey.get(`${fp}\0${n}`);
      return k === 'FUNCTION' || k === 'CLASS';
    }).length
  ), 0);
  const topographyFnClassShare = topographySymbols > 0 ? +(topoFnClassCount / topographySymbols).toFixed(2) : null;

  rows.push({
    id: d.id, theory: d.theory, latencyMs, briefBytes, estTokens: Math.round(briefBytes / 4),
    excerpted: brief.coverage.excerptedPaths.length, topography: Boolean(brief.topography),
    topographyFiles, topographySymbols, topographyFnClassShare,
    recall, excerptPrecision,
    forbiddenFileHits: forbiddenFileHitsList.length,
    ...(forbiddenFileHitsList.length > 0 ? { forbiddenFileHitsList } : {}),
    expectedCallerHits: expectedHits.length, expectedCallerTotal: expectedTotal,
    forbiddenHits: forbiddenHits.length, forbiddenHitsList: forbiddenHits,
    testCallerLocations, unlinkedProxy: unlinked.length, unlinkedList: unlinked,
    hubMaxShare: +hubMaxShare.toFixed(2), securityFilesFound: (d.securityFiles ?? []).length ? securityFound : undefined,
    notDiscoveredMet: (d.expectNotDiscovered ?? []).length ? (d.expectNotDiscovered ?? []).every((f) => brief.coverage.referencedPathsNotDiscovered.includes(f)) : undefined,
    topographyMet: d.expectTopography !== undefined ? Boolean(brief.topography) === d.expectTopography : undefined,
  });
}

const sum = (f) => rows.reduce((a, r) => a + (f(r) ?? 0), 0);
const precRows = rows.filter((r) => r.excerptPrecision !== null);
const topoRows = rows.filter((r) => r.topography && r.topographyFnClassShare !== null);
console.log(JSON.stringify({
  observeMs,
  files: workspaceObservation.discovery.files.length,
  demands: rows.length,
  totals: {
    briefBytes: sum((r) => r.briefBytes),
    estTokens: sum((r) => r.estTokens),
    meanLatencyMs: Math.round(rows.reduce((a, r) => a + r.latencyMs, 0) / rows.length),
    meanExcerptPrecision: precRows.length ? +(precRows.reduce((a, r) => a + r.excerptPrecision, 0) / precRows.length).toFixed(2) : null,
    forbiddenFileHits: sum((r) => r.forbiddenFileHits),
    topographyDemands: topoRows.length,
    meanTopographyFiles: topoRows.length ? Math.round(topoRows.reduce((a, r) => a + r.topographyFiles, 0) / topoRows.length) : 0,
    meanTopographyFnClassShare: topoRows.length ? +(topoRows.reduce((a, r) => a + r.topographyFnClassShare, 0) / topoRows.length).toFixed(2) : null,
    forbiddenHits: sum((r) => r.forbiddenHits),
    expectedCallerHits: sum((r) => r.expectedCallerHits),
    expectedCallerTotal: sum((r) => r.expectedCallerTotal),
    unlinkedProxy: sum((r) => r.unlinkedProxy),
    testCallerLocations: sum((r) => r.testCallerLocations),
  },
  rows,
}, null, 2));
