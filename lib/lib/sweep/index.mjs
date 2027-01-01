// CLI entry for `aegis sweep --demand <arquivo.json>`.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { loadDemand, runSweep } from './engine.mjs';

export function parseSweepArgs(argv) {
  const out = {
    demand: null, root: null, noRobot: false, robot: null, json: false, out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--demand') out.demand = argv[++i];
    else if (a === '--root') out.root = argv[++i];
    else if (a === '--no-robot') out.noRobot = true;
    else if (a === '--robot') out.robot = argv[++i];
    else if (a === '--json') out.json = true;
    else if (a === '--out') out.out = argv[++i];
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
  const demand = loadDemand(resolve(cwd, opts.demand));
  const root = resolve(cwd, opts.root || demand.root || cwd);
  const report = await runSweep({
    demand,
    root,
    noRobot: opts.noRobot || opts.robot === 'none',
    robotMode: opts.robot,
  });
  const json = JSON.stringify(report, null, 2);
  if (opts.out) writeFileSync(resolve(cwd, opts.out), `${json}\n`);
  process.stdout.write(`${json}\n`);
  if (!report.ok) process.exitCode = 1;
  return report;
}

export { loadDemand, runSweep };
