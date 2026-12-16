import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';

const rootDir = resolve(import.meta.dirname, '../../..');

test('AC-1 regras universais da legacy bloqueiam async forEach, NaN, mixed-then, async executor, bracket-private e useless-catch', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-legacy-lint-'));
  try {
    cpSync(resolve(rootDir, 'eslint.config.js'), resolve(dir, 'eslint.config.js'));
    symlinkSync(resolve(rootDir, 'node_modules'), resolve(dir, 'node_modules'), 'dir');
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'legacy-lint', type: 'module' }));
    writeFileSync(resolve(dir, 'src/bad.mjs'), [
      'export async function bad(xs, p, o, v) {',
      '  xs.forEach(async (x) => { await x; });',
      '  if (v === NaN) return 1;',
      '  p.then(() => 1, () => 2);',
      '  const q = new Promise(async () => {});',
      "  const hidden = o['#secret'];",
      '  try { await q; } catch (e) { throw e; }',
      '  return hidden;',
      '}',
      '',
    ].join('\n'));
    const res = spawnSync(resolve(rootDir, 'node_modules/.bin/eslint'), ['src'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, AEGIS_SRC_DIRS: 'src' },
    });
    assert.notEqual(res.status, 0, `eslint deveria falhar: ${res.stdout}${res.stderr}`);
    for (const marker of ['Async callback in forEach', 'use-isnan', 'Mixed then', 'no-async-promise-executor', 'Bracket access', 'no-useless-catch']) {
      assert.ok(res.stdout.includes(marker), `esperado ${marker} em: ${res.stdout}`);
    }
    writeFileSync(resolve(dir, 'src/bad.mjs'), 'export function ok(v) { return Number.isNaN(v) ? 0 : v; }\n');
    const clean = spawnSync(resolve(rootDir, 'node_modules/.bin/eslint'), ['src'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, AEGIS_SRC_DIRS: 'src' },
    });
    assert.equal(clean.status, 0, `eslint limpo deveria passar: ${clean.stdout}${clean.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-2 aegis report resume HEAD e carimbos sem inventar correspondência', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-report-'));
  try {
    const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@aegis.local']);
    git(['config', 'user.name', 'Aegis Test']);
    writeFileSync(resolve(dir, 'a.txt'), 'x\n');
    git(['add', 'a.txt']);
    git(['commit', '-qm', 'feat: exemplo']);
    mkdirSync(resolve(dir, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(dir, '.harness/runtime/last-check.json'), JSON.stringify({
      schema: 'aegis.check_pass.v2', stateDigest: 'a'.repeat(64),
      scenarioTrace: [{ id: 'AC-1', status: 'passed', file: 'src/a.test.mjs', title: 'AC-1 funciona' }],
    }));
    writeFileSync(resolve(dir, '.harness/runtime/contract-review.json'), JSON.stringify({
      verdict: 'PASS', reviewerId: 'externo-1', reviewDigest: 'b'.repeat(64),
    }));
    const res = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), 'report', '--json'], { cwd: dir, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.head.subject, 'feat: exemplo');
    assert.deepEqual(report.head.files, ['a.txt']);
    assert.equal(report.lastCheck.scenarioTrace[0].id, 'AC-1');
    assert.equal(report.review.reviewerId, 'externo-1');
    const text = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), 'report'], { cwd: dir, encoding: 'utf8' });
    assert.ok(text.stdout.includes('não afirma correspondência com o HEAD'), text.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-3 check --targeted roda só testes afetados e declara os pulados', async () => {
  const { runProductCheck } = await import('../../lib/product_checker.mjs');
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-targeted-'));
  try {
    const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@aegis.local']);
    git(['config', 'user.name', 'Aegis Test']);
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'targeted', type: 'module' }));
    writeFileSync(resolve(dir, 'src/mod.mjs'), 'export const value = 1;\n');
    writeFileSync(resolve(dir, 'src/mod.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from './mod.mjs';\ntest('mod value', () => assert.equal(value, 2));\n");
    writeFileSync(resolve(dir, 'src/other.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('other quebra', () => assert.equal(1, 2));\n");
    git(['add', '-A']);
    git(['commit', '-qm', 'baseline']);
    writeFileSync(resolve(dir, 'src/mod.mjs'), 'export const value = 2;\n');
    const report = runProductCheck({
      repositoryRoot: dir,
      contractPath: resolve(dir, '.harness/runtime/contract.md'),
      allowPaths: ['src/mod.mjs'],
      targeted: true,
    });
    assert.equal(report.ok, true, JSON.stringify(report.results));
    assert.ok(report.warnings.some((w) => w.includes('--targeted') && w.includes('src/other.test.mjs')), report.warnings.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-4 reviewer externo opcional devolve identidade e digest sem expor chave', async () => {
  const { createServer } = await import('node:http');
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-reviewer-'));
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      assert.ok(req.headers.authorization === 'Bearer segredo-de-teste');
      assert.ok(body.includes('AC-1'));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'PASS\ncontrato falsificável' } }] }));
    });
  });
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    writeFileSync(resolve(dir, 'contract.md'), '# Contrato\n- AC-1 dado x então y\n');
    const res = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [resolve(rootDir, 'tools/external-reviewer.mjs'), '--contract', resolve(dir, 'contract.md')], {
        env: {
          ...process.env,
          AEGIS_REVIEWER_BASE_URL: `http://127.0.0.1:${port}/v1`,
          AEGIS_REVIEWER_MODEL: 'modelo-teste',
          AEGIS_REVIEWER_API_KEY: 'segredo-de-teste',
          AEGIS_REVIEWER_ID: 'externo-1',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('error', rejectPromise);
      child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stdout.includes('segredo-de-teste') && !res.stderr.includes('segredo-de-teste'));
    const out = JSON.parse(res.stdout);
    assert.equal(out.verdict, 'PASS');
    assert.equal(out.reviewerId, 'externo-1');
    assert.match(out.reviewDigest, /^[0-9a-f]{64}$/u);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1: aegis report ignora GIT_DIR e GIT_WORK_TREE herdados via runGitCommand sanitizado', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-report-sanitized-env-'));
  const nonGit = mkdtempSync(resolve(tmpdir(), 'aegis-report-non-git-'));
  try {
    const git = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@aegis.local']);
    git(['config', 'user.name', 'Aegis Test']);
    writeFileSync(resolve(repo, 'a.txt'), 'ok\n');
    git(['add', 'a.txt']);
    git(['commit', '-qm', 'feat: baseline']);
    const expectedHead = git(['rev-parse', 'HEAD']).stdout.trim();
    assert.match(expectedHead, /^[0-9a-f]{40}$/u);

    const pollutedEnv = { ...process.env, GIT_DIR: '/nonexistent', GIT_WORK_TREE: '/nonexistent' };
    const res = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), 'report', '--json'], {
      cwd: repo,
      encoding: 'utf8',
      env: pollutedEnv,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.head?.sha, expectedHead);
    assert.deepEqual(report.head?.files, ['a.txt']);
    assert.equal(report.workingTreeClean, true);

    const outside = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), 'report', '--json'], {
      cwd: nonGit,
      encoding: 'utf8',
    });
    assert.equal(outside.status, 0, outside.stderr);
    const outsideReport = JSON.parse(outside.stdout);
    assert.equal(outsideReport.head, null);
    assert.equal(outsideReport.workingTreeClean, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
  }
});
