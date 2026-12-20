import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const rootDir = resolve(import.meta.dirname, '../..');
const cliPath = resolve(rootDir, 'lib/aegis_cli.mjs');
const repo = process.cwd();
const env = { ...process.env, AEGIS_ROOT: repo };

function runCli(args) {
  const res = spawnSync(process.execPath, [cliPath, ...args], { cwd: repo, env, encoding: 'utf8' });
  process.stdout.write(res.stdout ?? '');
  process.stderr.write(res.stderr ?? '');
  return res.status ?? 1;
}

function authorizedPaths() {
  try {
    const contract = JSON.parse(readFileSync(resolve(repo, '.harness/runtime/contract.json'), 'utf8'));
    return Array.isArray(contract.authorizedFiles)
      ? contract.authorizedFiles.map((file) => file?.path).filter((value) => typeof value === 'string' && value.length > 0)
      : [];
  } catch {
    return [];
  }
}

if (process.argv[2] !== 'check') {
  process.stderr.write('[AEGIS][PILOT] uso: pilot_check.mjs check\n');
  process.exit(2);
}

const checkStatus = runCli(['check']);
if (checkStatus !== 0) process.exit(checkStatus);

const paths = authorizedPaths();
if (paths.length === 0) {
  process.stderr.write('[AEGIS][PILOT] contrato sem authorizedFiles em contract.json\n');
  process.exit(1);
}

const add = spawnSync('git', ['add', '--', ...paths], { cwd: repo, encoding: 'utf8' });
if (add.status !== 0) {
  process.stdout.write(add.stdout ?? '');
  process.stderr.write(add.stderr ?? '');
  process.exit(add.status ?? 1);
}

const verifyStatus = runCli(['verify-staged']);
process.exit(verifyStatus);
