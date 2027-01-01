// Optional deterministic passes for a sweep demand. The engine stays
// generic: a demand names a pass kind; lint is one registered kind.
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import { runLintPipeline } from '../lint_pipeline.mjs';
import { buildSanitizedEnv } from '../subprocess_env.mjs';

export const LINT_HEAP_MB = 6144;
const HEAP_FLOOR_BYTES = 5 * 1024 * 1024 * 1024;

export function currentHeapLimitBytes() {
  return v8.getHeapStatistics().heap_size_limit;
}

export function needsLargerHeap(limitBytes = currentHeapLimitBytes()) {
  return !Number.isFinite(limitBytes) || limitBytes < HEAP_FLOOR_BYTES;
}

function runLintPass(root, { suite = false } = {}) {
  return runLintPipeline({ root, suite });
}

const PASSES = new Map([
  ['lint-no-explicit-any', runLintPass],
]);

export function listDeterministicPasses() {
  return [...PASSES.keys()];
}

export function runDeterministicPass(root, pass, opts = {}) {
  if (!pass || !pass.kind) return { ok: true, skipped: true, elapsedMs: 0 };
  const impl = PASSES.get(pass.kind);
  if (!impl) return { ok: false, reason: `passe_desconhecido:${pass.kind}`, elapsedMs: 0 };
  const t0 = Date.now();
  if (pass.kind === 'lint-no-explicit-any' && needsLargerHeap() && !opts.inProcess) {
    const child = spawnDeterministicChild(root, pass, opts);
    return { ...child, elapsedMs: Date.now() - t0, heapMb: LINT_HEAP_MB, spawned: true };
  }
  const result = impl(root, { suite: !!opts.suite, ...(pass.options || {}) });
  return { ...result, elapsedMs: Date.now() - t0, heapMb: Math.round(currentHeapLimitBytes() / (1024 * 1024)), spawned: false };
}

export function spawnDeterministicChild(root, pass, opts = {}) {
  const self = resolve(new URL(import.meta.url).pathname);
  const argv = [
    `--max-old-space-size=${LINT_HEAP_MB}`,
    self,
    '--kind', pass.kind,
    '--root', root,
  ];
  if (opts.suite) argv.push('--suite');
  // Read child stdout from a file. A pipe can truncate a large JSON report
  // and JSON.parse('') then throws "Unexpected end of JSON input".
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-sweep-child-'));
  const outPath = resolve(dir, 'stdout.json');
  const errPath = resolve(dir, 'stderr.txt');
  const outFd = openSync(outPath, 'w');
  const errFd = openSync(errPath, 'w');
  let r;
  try {
    r = spawnSync(process.execPath, argv, {
      cwd: root,
      timeout: opts.timeoutMs || 600_000,
      env: buildSanitizedEnv(),
      stdio: ['ignore', outFd, errFd],
    });
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
  let stdout = '';
  let stderr = '';
  try { stdout = readFileSync(outPath, 'utf8'); } catch { stdout = ''; }
  try { stderr = readFileSync(errPath, 'utf8'); } catch { stderr = ''; }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup best-effort */ }
  const parsed = parseChildJson(stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      reason: parsed.reason || 'passe_filho_json_invalido',
      childStatus: r?.status ?? 1,
      stderr: stderr.slice(0, 500),
    };
  }
  return { ...parsed.value, childStatus: r?.status ?? 1 };
}

export function parseChildJson(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) return { ok: false, reason: 'passe_filho_json_vazio', value: null };
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object') return { ok: false, reason: 'passe_filho_json_invalido', value: null };
    return { ok: true, reason: null, value };
  } catch {
    return { ok: false, reason: 'passe_filho_json_truncado', value: null };
  }
}

function parseCli(argv) {
  const out = { kind: null, root: null, suite: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--kind') out.kind = argv[++i];
    else if (a === '--root') out.root = argv[++i];
    else if (a === '--suite') out.suite = true;
  }
  return out;
}

const isCli = process.argv[1] && existsSync(process.argv[1])
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isCli) {
  const opts = parseCli(process.argv.slice(2));
  if (!opts.kind || !opts.root) {
    process.stderr.write('uso: node lib/lib/sweep/deterministic.mjs --kind lint-no-explicit-any --root <alvo>\n');
    process.exit(1);
  }
  const result = runDeterministicPass(opts.root, { kind: opts.kind }, { suite: opts.suite, inProcess: true });
  const json = JSON.stringify(result, (k, v) => (
    k === 'session' || k === 'diagnostics' || k === 'out' || k === 'appOut' || k === 'testOut' ? undefined : v
  ));
  process.stdout.write(`${json}\n`);
  process.exit(result.ok ? 0 : 1);
}
