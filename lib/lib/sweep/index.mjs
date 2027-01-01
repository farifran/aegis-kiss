// CLI entry for `aegis sweep --demand <arquivo.json>`.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { loadDemand, runSweep } from './engine.mjs';

export function parseSweepArgs(argv) {
  const out = {
    demand: null, root: null, noRobot: false, robot: null, json: false, out: null,
    budgetTokens: null, budgetUsd: null, budgetMs: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--demand') out.demand = argv[++i];
    else if (a === '--root') out.root = argv[++i];
    else if (a === '--no-robot') out.noRobot = true;
    else if (a === '--robot') out.robot = argv[++i];
    else if (a === '--json') out.json = true;
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--budget-tokens') out.budgetTokens = Number(argv[++i]);
    else if (a === '--budget-usd') out.budgetUsd = Number(argv[++i]);
    else if (a === '--budget-ms') out.budgetMs = Number(argv[++i]);
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`unknown_argument:${a}`);
  }
  return out;
}

export async function executeSweepCommand(args, { cwd = process.cwd() } = {}) {
  const opts = parseSweepArgs(args);
  if (opts.help || !opts.demand) {
    process.stdout.write('uso: aegis sweep --demand <arquivo.json> [--root <alvo>] [--no-robot] [--robot fake] [--json] [--out relatorio.json]\n');
    if (!opts.demand && !opts.help) process.exitCode = 1;
    return null;
  }
  const outPath = opts.out ? resolve(cwd, opts.out) : null;
  let report;
  try {
    const demand = loadDemand(resolve(cwd, opts.demand));
    demand.budget = { ...(demand.budget || {}) };
    if (Number.isFinite(opts.budgetTokens)) demand.budget.tokens = opts.budgetTokens;
    if (Number.isFinite(opts.budgetUsd)) demand.budget.allowanceUsd = opts.budgetUsd;
    if (Number.isFinite(opts.budgetMs)) demand.budget.wallMs = opts.budgetMs;
    const root = resolve(cwd, opts.root || demand.root || cwd);
    report = await runSweep({
      demand,
      root,
      noRobot: opts.noRobot || opts.robot === 'none',
      robotMode: opts.robot,
    });
  } catch (err) {
    report = {
      ok: false,
      error: String(err && err.message ? err.message : err),
      partial: true,
      points: null,
      robot: { calls: 0, tokens: 0, humanReview: [] },
    };
  }
  let json;
  try {
    json = JSON.stringify(report, null, 2);
  } catch (err) {
    json = JSON.stringify({
      ok: false,
      partial: true,
      error: `relatorio_nao_serializavel:${String(err.message || err)}`,
      robot: report?.robot || { calls: 0, tokens: 0, humanReview: [] },
      points: report?.points || null,
    }, null, 2);
  }
  if (outPath) writeFileSync(outPath, `${json}\n`);
  process.stdout.write(`${json}\n`);
  if (!report?.ok) process.exitCode = 1;
  return report;
}

export { loadDemand, runSweep };
