#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const rootDir = resolve(import.meta.dirname, '../..');
const srcPath = resolve(rootDir, 'scripts/lib/source_evidence.mjs');
const src = readFileSync(srcPath, 'utf8');
const totalLoc = src.split('\n').length;
const nonEmptyLoc = src.split('\n').filter((l) => l.trim().length > 0).length;

const adv = JSON.parse(execFileSync(process.execPath, [resolve(rootDir, 'benchmarks/discovery/adversarial.mjs'), '--json'], { cwd: rootDir, encoding: 'utf8' }));
const hold = JSON.parse(execFileSync(process.execPath, [resolve(rootDir, 'benchmarks/discovery/holdout_aegis.mjs'), '--json'], { cwd: rootDir, encoding: 'utf8' }));
const run = JSON.parse(execFileSync(process.execPath, [resolve(rootDir, 'benchmarks/discovery/run.mjs')], { cwd: rootDir, encoding: 'utf8' }));

const invariants = {
  strictLeaksZero: run.totals.forbiddenFileHits === 0,
  forbiddenCallersZero: run.totals.forbiddenHits === 0,
  vagueSilenceAll: adv.silenceOk === adv.silenceTotal && adv.silenceNoiseBytes === 0
    && hold.silenceOk === hold.silenceTotal && hold.silenceNoiseBytes === 0,
  structuralScanAll: adv.scanOk === adv.scanTotal && hold.scanOk === hold.scanTotal,
  latencyUnder300ms: adv.avgMs <= 300 && hold.avgMs <= 300 && run.totals.meanLatencyMs <= 300,
};
const allInvariantsOk = Object.values(invariants).every(Boolean);

const summary = {
  loc: { total: totalLoc, nonEmpty: nonEmptyLoc, bytes: Buffer.byteLength(src, 'utf8') },
  invariantsOk: allInvariantsOk,
  invariants,
  adv: {
    hitTop: `${adv.hitAnyTop}/${adv.targetedCount}`,
    exactAll: `${adv.hitAllTop}/${adv.targetedCount}`,
    hitCand: `${adv.hitAnyCand}/${adv.targetedCount}`,
    prec: +(adv.meanPrec * 100).toFixed(1),
    rec: +(adv.meanRec * 100).toFixed(1),
    wastePct: +(adv.wastedRate * 100).toFixed(1),
    wasteBytes: adv.totalWastedBytes,
    codeBytes: adv.totalCodeBytes,
    avgMdBytes: adv.avgMdBytes,
    avgPicks: adv.avgPicks,
    silence: `${adv.silenceOk}/${adv.silenceTotal}`,
    scan: `${adv.scanOk}/${adv.scanTotal}`,
    avgMs: adv.avgMs,
  },
  holdout: {
    hitTop: `${hold.hitAnyTop}/${hold.targetedCount}`,
    exactAll: `${hold.hitAllTop}/${hold.targetedCount}`,
    hitCand: `${hold.hitAnyCand}/${hold.targetedCount}`,
    prec: +(hold.meanPrec * 100).toFixed(1),
    rec: +(hold.meanRec * 100).toFixed(1),
    wastePct: +(hold.wastedRate * 100).toFixed(1),
    silence: `${hold.silenceOk}/${hold.silenceTotal}`,
    scan: `${hold.scanOk}/${hold.scanTotal}`,
    avgMs: hold.avgMs,
  },
  frozen: {
    callers: `${run.totals.expectedCallerHits}/${run.totals.expectedCallerTotal}`,
    forbiddenCallers: run.totals.forbiddenHits,
    strictLeaks: run.totals.forbiddenFileHits,
    meanExcerptPrec: run.totals.meanExcerptPrecision,
    briefBytes: run.totals.briefBytes,
    meanMs: run.totals.meanLatencyMs,
  },
};

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} else {
  const s = summary;
  process.stdout.write(
    `LOC=${s.loc.total} (code=${s.loc.nonEmpty}) | inv=${s.invariantsOk ? 'PASS' : 'FAIL'} | `
    + `Adv: Hit=${s.adv.hitTop} Exact=${s.adv.exactAll} Prec=${s.adv.prec}% Rec=${s.adv.rec}% Waste=${s.adv.wastePct}% | `
    + `Hold: Hit=${s.holdout.hitTop} Exact=${s.holdout.exactAll} Prec=${s.holdout.prec}% Rec=${s.holdout.rec}% Waste=${s.holdout.wastePct}% | `
    + `Silence=${s.adv.silence}+${s.holdout.silence} Callers=${s.frozen.callers} Forb=${s.frozen.forbiddenCallers} Leaks=${s.frozen.strictLeaks}\n`,
  );
}
if (!allInvariantsOk) process.exit(1);
