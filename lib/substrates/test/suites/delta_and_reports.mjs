import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import ts from 'typescript';
import { analyzeSingleFileWithAstAdapter } from '../../../lib/ast_adapters.mjs';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { isPlainObject } from '../../../lib/canonical_json.mjs';
import { resolveGitHeadSha, verifyContract, writeContractVerificationStamp } from '../../../lib/contract_verifier.mjs';
import { collectReviewDeltaPacket, formatCheckReport, runProductCheck } from '../../../lib/product_checker.mjs';
import { removeSafePath, writeFileAtomicSafe } from '../../../lib/safe_fs.mjs';
import { buildSanitizedEnv } from '../../../lib/subprocess_env.mjs';
import { parseGitPorcelainZ } from '../../../lib/review_delta.mjs';
import { observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { contractData, humanEnvFor, initGitRepo, rootDir, writeContractFixture } from '../_helpers.mjs';
test('D3 AC-1: packet lista rename, staged, binário e não rastreados com runtime filtrado', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-d3-ac1-'));
  try {
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repo, 'a.txt'), 'linha1\nlinha2\n');
    writeFileSync(resolve(repo, 'c.txt'), 'x\n');
    writeFileSync(resolve(repo, 'bin.dat'), Buffer.from([0, 1, 2]));
    writeFileSync(resolve(repo, '.harness/runtime/keep.txt'), 'base\n');
    initGitRepo(repo);
    const base = resolveGitHeadSha(repo);
    execFileSync('git', ['mv', 'a.txt', 'b.txt'], { cwd: repo });
    writeFileSync(resolve(repo, 'b.txt'), 'linha1\nlinha2\nlinha3\n');
    writeFileSync(resolve(repo, 'c.txt'), 'x\ny\n');
    writeFileSync(resolve(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
    writeFileSync(resolve(repo, 'staged.ts'), 'export const s = 1;\n');
    execFileSync('git', ['add', 'staged.ts'], { cwd: repo });
    writeFileSync(resolve(repo, 'u.txt'), 'untracked\n');
    writeFileSync(resolve(repo, 'bad name.txt'), 'evil\n');
    writeFileSync(resolve(repo, '.harness/runtime/keep.txt'), 'modificado\n');
    writeFileSync(resolve(repo, '.harness/runtime/scratch.txt'), 'scratch\n');

    const packet = collectReviewDeltaPacket({ repositoryRoot: repo, baseCommitSha: base });
    assert.equal(packet.available, true);
    assert.equal(packet.reason, null);
    assert.equal(packet.baseCommitSha, base);
    assert.equal(packet.baseIsAncestor, true);
    const byPath = new Map(packet.changedFiles.map((f) => [f.path, f]));
    assert.deepEqual(byPath.get('b.txt'), { path: 'b.txt', status: 'R', previousPath: 'a.txt', insertions: 1, deletions: 0 });
    assert.deepEqual(byPath.get('c.txt'), { path: 'c.txt', status: 'M', previousPath: null, insertions: 1, deletions: 0 });
    assert.deepEqual(byPath.get('staged.ts'), { path: 'staged.ts', status: 'A', previousPath: null, insertions: 1, deletions: 0 });
    assert.deepEqual(byPath.get('bin.dat'), { path: 'bin.dat', status: 'M', previousPath: null, insertions: null, deletions: null });
    assert.equal(byPath.has('a.txt'), false);
    assert.equal(packet.changedFiles.some((f) => f.path.startsWith('.harness/runtime')), false);
    assert.deepEqual(packet.untrackedFiles, ['bad name.txt', 'u.txt']);
    const rawNewline = parseGitPorcelainZ('?? bad\nname.txt\0?? u.txt\0');
    assert.equal(rawNewline.untrackedFiles.has('bad\nname.txt'), true);
    assert.deepEqual(packet.totals, { files: 6, trackedFiles: 4, untrackedFiles: 2, insertions: 3, deletions: 0, binaryFiles: 1 });
    assert.equal(packet.truncated, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('D3 AC-2: degradação explícita sem lançar para base ausente, inválida ou indisponível', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-d3-ac2-'));
  try {
    writeFileSync(resolve(repo, 'a.txt'), 'a\n');
    initGitRepo(repo);
    const head = resolveGitHeadSha(repo);
    const zeroTotals = { files: 0, trackedFiles: 0, untrackedFiles: 0, insertions: 0, deletions: 0, binaryFiles: 0 };
    assert.deepEqual(collectReviewDeltaPacket({ repositoryRoot: repo, baseCommitSha: null }), {
      available: false, reason: 'base_missing', baseCommitSha: null, headCommitSha: head,
      baseIsAncestor: null, changedFiles: [], untrackedFiles: [], totals: zeroTotals, truncated: false,
    });
    const invalid = collectReviewDeltaPacket({ repositoryRoot: repo, baseCommitSha: 'base; rm -rf /' });
    assert.equal(invalid.available, false);
    assert.equal(invalid.reason, 'base_invalid');
    assert.equal(invalid.baseCommitSha, null);
    assert.equal(invalid.headCommitSha, head);
    const unknownSha = '0'.repeat(40);
    const unknown = collectReviewDeltaPacket({ repositoryRoot: repo, baseCommitSha: unknownSha });
    assert.equal(unknown.reason, 'git_unavailable');
    assert.equal(unknown.baseCommitSha, unknownSha);
    assert.equal(unknown.headCommitSha, head);
    const nonString = collectReviewDeltaPacket({ repositoryRoot: repo, baseCommitSha: 42 });
    assert.equal(nonString.reason, 'base_invalid');
    const notRepo = mkdtempSync(resolve(tmpdir(), 'aegis-d3-ac2-norepo-'));
    try {
      assert.deepEqual(collectReviewDeltaPacket({ repositoryRoot: notRepo, baseCommitSha: 'a'.repeat(40) }), {
        available: false, reason: 'git_unavailable', baseCommitSha: 'a'.repeat(40), headCommitSha: null,
        baseIsAncestor: null, changedFiles: [], untrackedFiles: [], totals: zeroTotals, truncated: false,
      });
    } finally {
      rmSync(notRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('D3 AC-3: base reescrita sinaliza baseIsAncestor false e mantém o delta vs base', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-d3-ac3-'));
  try {
    writeFileSync(resolve(repo, 'f.txt'), 'v1\n');
    initGitRepo(repo);
    const base = resolveGitHeadSha(repo);
    writeFileSync(resolve(repo, 'f.txt'), 'v2\n');
    execFileSync('git', ['add', 'f.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'v2'], { cwd: repo });
    execFileSync('git', ['reset', '--soft', base], { cwd: repo });
    execFileSync('git', ['commit', '-q', '--amend', '-m', 'base-reescrita'], { cwd: repo });
    writeFileSync(resolve(repo, 'g.txt'), 'novo\n');
    execFileSync('git', ['add', 'g.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'g'], { cwd: repo });

    const packet = collectReviewDeltaPacket({ repositoryRoot: repo, baseCommitSha: base });
    assert.equal(packet.available, true);
    assert.equal(packet.baseIsAncestor, false);
    const byPath = new Map(packet.changedFiles.map((f) => [f.path, f]));
    assert.deepEqual(byPath.get('f.txt'), { path: 'f.txt', status: 'M', previousPath: null, insertions: 1, deletions: 1 });
    assert.deepEqual(byPath.get('g.txt'), { path: 'g.txt', status: 'A', previousPath: null, insertions: 1, deletions: 0 });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('D3 AC-4: teto de 50 por lista com totais completos e resposta determinística', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-d3-ac4-'));
  try {
    for (let i = 0; i < 55; i += 1) writeFileSync(resolve(repo, `t${String(i).padStart(2, '0')}.txt`), 'base\n');
    initGitRepo(repo);
    const base = resolveGitHeadSha(repo);
    for (let i = 0; i < 55; i += 1) {
      writeFileSync(resolve(repo, `t${String(i).padStart(2, '0')}.txt`), 'base\nmudou\n');
      writeFileSync(resolve(repo, `u${String(i).padStart(2, '0')}.txt`), 'novo\n');
    }
    const first = collectReviewDeltaPacket({ repositoryRoot: repo, baseCommitSha: base });
    const second = collectReviewDeltaPacket({ repositoryRoot: repo, baseCommitSha: base });
    assert.deepEqual(second, first);
    assert.equal(first.changedFiles.length, 50);
    assert.equal(first.untrackedFiles.length, 50);
    assert.equal(first.truncated, true);
    assert.equal(first.changedFiles[0].path, 't00.txt');
    assert.equal(first.changedFiles[49].path, 't49.txt');
    assert.equal(first.untrackedFiles[0], 'u00.txt');
    assert.deepEqual(first.totals, { files: 110, trackedFiles: 55, untrackedFiles: 55, insertions: 55, deletions: 0, binaryFiles: 0 });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function assertRenderedDeltaPacketLimits() {
  const renderRepo = mkdtempSync(resolve(tmpdir(), 'aegis-d3-ac5-render-'));
  try {
    mkdirSync(resolve(renderRepo, 'src'), { recursive: true });
    writeFileSync(resolve(renderRepo, 'src/a.ts'), 'export const a = 1;\n');
    const observation = observeWorkspace(renderRepo);
    const brief = buildDemandBrief({ repositoryRoot: renderRepo, intent: 'Ajustar src/a.ts', workspaceObservation: observation });
    const changedFiles = [
      { path: 'src/new.ts', status: 'R', previousPath: 'src/old.ts', insertions: 2, deletions: 1 },
      { path: 'src/bin.dat', status: 'M', previousPath: null, insertions: null, deletions: null },
    ];
    for (let i = 0; i < 28; i += 1) {
      changedFiles.push({ path: `src/f${String(i).padStart(2, '0')}.ts`, status: 'M', previousPath: null, insertions: 1, deletions: 0 });
    }
    brief.reviewDelta = {
      available: true, reason: null, baseCommitSha: 'a'.repeat(40), headCommitSha: 'b'.repeat(40),
      baseIsAncestor: true, changedFiles, untrackedFiles: ['src/u1.ts', 'src/u2.ts'],
      totals: { files: 32, trackedFiles: 30, untrackedFiles: 2, insertions: 30, deletions: 1, binaryFiles: 1 }, truncated: false,
    };
    const md = renderBriefMarkdown(brief);
    const section = md.slice(md.indexOf('## Packet de delta'), md.indexOf('## 2. Cobertura'));
    assert.ok(section.includes('`src/old.ts` → `src/new.ts` (R, +2/-1)'), section);
    assert.ok(section.includes('`src/bin.dat` (M, binário)'), section);
    assert.ok(section.includes('**Não rastreados:** `src/u1.ts`, `src/u2.ts`'), section);
    assert.ok(section.includes('(+5 arquivo(s) rastreado(s)'), section);
    const changedLines = section.split('\n').filter((line) => line.startsWith('- `src/')).length;
    assert.equal(changedLines, 25);
  } finally {
    rmSync(renderRepo, { recursive: true, force: true });
  }
}

test('D3 AC-5: status e brief emitem o packet nas duas superfícies e omitem quando limpo', () => {
  const cliPath = resolve(rootDir, 'lib/aegis_cli.mjs');
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-d3-ac5-'));
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    writeFileSync(resolve(repo, 'src/a.ts'), 'export const a = 1;\n');
    initGitRepo(repo);
    const head1 = resolveGitHeadSha(repo);
    const runCli = (args) => execFileSync(process.execPath, [cliPath, ...args], { cwd: repo, env: humanEnvFor(repo), encoding: 'utf8' });

    const noMetaStatus = JSON.parse(runCli(['status']));
    assert.equal(noMetaStatus.reviewDelta.available, false);
    assert.equal(noMetaStatus.reviewDelta.reason, 'base_missing');

    runCli(['brief', 'Ajustar src/a.ts']);
    writeFileSync(resolve(repo, 'src/a.ts'), 'export const a = 1;\nexport const b = 2;\n');
    writeFileSync(resolve(repo, 'src/new.ts'), 'export const n = 3;\n');

    const statusRaw = runCli(['status']);
    assert.equal(statusRaw.trim().includes('\n'), false, 'status JSON must stay compact for agent context');
    const statusJson = JSON.parse(statusRaw);
    assert.equal(statusJson.status, 'BRIEF_READY');
    assert.equal(statusJson.reviewDelta.available, true);
    assert.equal(statusJson.reviewDelta.baseCommitSha, head1);
    assert.ok(statusJson.reviewDelta.changedFiles.some((f) => f.path === 'src/a.ts' && f.insertions === 1 && f.deletions === 0));
    assert.ok(statusJson.reviewDelta.untrackedFiles.includes('src/new.ts'));

    const briefRaw = runCli(['brief', 'Ajustar src/a.ts', '--json']);
    assert.equal(briefRaw.trim().includes('\n'), false, 'brief --json must stay compact for agent context');
    const briefJson = JSON.parse(briefRaw);
    assert.equal(briefJson.reviewDelta.available, true);
    assert.equal(briefJson.reviewDelta.baseCommitSha, head1);

    const compactPass = formatCheckReport({
      ok: true,
      results: [
        { name: 'escopo', ok: true, summary: '1 arquivo', details: [] },
        { name: 'testes', ok: true, summary: '3 casos PASS', details: [] },
      ],
      warnings: [],
    });
    assert.equal(compactPass, '[AEGIS][CHECK] PASS — escopo: 1 arquivo · testes: 3 casos PASS\n');

    const dirtyOut = runCli(['brief']);
    assert.ok(dirtyOut.includes('delta do reviewer'), dirtyOut);
    const briefMd = readFileSync(resolve(repo, '.harness/runtime/brief.md'), 'utf8');
    assert.ok(briefMd.includes('## Packet de delta para o reviewer (S4.1/S4.2)'));
    assert.ok(briefMd.includes('`src/a.ts` (M, +1/-0)'), briefMd);
    assert.ok(briefMd.includes('src/new.ts'));

    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'feat'], { cwd: repo });
    runCli(['brief']);
    const cleanOut = runCli(['brief']);
    assert.equal(cleanOut.trim().includes('\n'), false, 'brief success summary must be one line');
    assert.ok(!cleanOut.includes('delta do reviewer'), cleanOut);
    const cleanMd = readFileSync(resolve(repo, '.harness/runtime/brief.md'), 'utf8');
    assert.equal(cleanMd.includes('## Packet de delta para o reviewer (S4.1/S4.2)'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  assertRenderedDeltaPacketLimits();
});

function buildCustomReportRunner({ writeFreshReport, replaceStaleDirWithFreshReport }) {
  const freshPayload = JSON.stringify({
    schema: 'aegis.test_report.v1',
    tests: [
      { file: 'src/core.test.js', title: 'AC-1: core base', status: 'passed' },
      { file: 'src/core.test.js', title: 'AC-2: core limite', status: 'passed' },
    ],
  });
  if (replaceStaleDirWithFreshReport) {
    return ['node', '-e', `require('node:fs').rmSync('out/report.json', { recursive: true, force: true }); require('node:fs').writeFileSync('out/report.json', ${JSON.stringify(freshPayload)});`];
  }
  if (writeFreshReport) {
    return ['node', '-e', `require('node:fs').mkdirSync('out', { recursive: true }); require('node:fs').writeFileSync('out/report.json', ${JSON.stringify(freshPayload)});`];
  }
  return ['node', '-e', 'process.exit(0)'];
}

async function buildCustomReportFixture({ titles, staleTitles, writeFreshReport = false, projectRoot = null, staleAsDirectory = false, replaceStaleDirWithFreshReport = false }) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-d4-report-'));
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  writeFileSync(resolve(repo, '.gitignore'), 'out/\n.harness/runtime/\n');
  writeFileSync(resolve(repo, 'src/core.js'), 'export function runCore() { return 2; }\n');
  const testSource = (titleList) => [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runCore } from './core.js';",
    ...titleList.map((title) => `test(${JSON.stringify(title)}, () => { assert.equal(runCore(), 2); });`),
    '',
  ].join('\n');
  writeFileSync(resolve(repo, 'src/core.test.js'), testSource(['core base original', 'core limite original']));
  const runner = buildCustomReportRunner({ writeFreshReport, replaceStaleDirWithFreshReport });
  writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
    ...(projectRoot ? { projectRoot } : {}),
    sourceRoots: ['src'],
    typecheckCommand: null,
    lintCommand: null,
    testCommand: runner,
    testReportFile: 'out/report.json',
  }, null, 2));
  initGitRepo(repo);
  const contractPath = resolve(repo, '.harness/runtime/contract.md');
  const data = contractData({
    scope: ['Ajustar core.'],
    authorizedFiles: ['src/core.js', 'src/core.test.js'],
    scenarios: [
      ['core', 'entrada válida', 'chama runCore', 'retorna soma'],
      ['core zero', 'entrada zero', 'chama runCore', 'retorna limite'],
    ],
  });
  writeContractFixture(contractPath, data);
  const verified = verifyContract({ repositoryRoot: repo, contractPath, sourceRoots: ['src'] });
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));
  await writeContractVerificationStamp({
    stampPath: resolve(repo, '.harness/runtime/contract-verified.json'),
    contractData: data,
    sourceRoots: ['src'],
    authorizedPaths: verified.authorizedPaths,
    baseCommitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
  });
  writeFileSync(resolve(repo, 'src/core.js'), 'export function runCore() { return 2 + 0; }\n');
  writeFileSync(resolve(repo, 'src/core.test.js'), testSource(titles));
  const stalePayload = JSON.stringify({
    schema: 'aegis.test_report.v1',
    tests: staleTitles.map((title) => ({ file: 'src/core.test.js', title, status: 'passed' })),
  });
  const staleDirs = [resolve(repo, 'out')];
  if (projectRoot) staleDirs.push(resolve(repo, projectRoot, 'out'));
  const stalePaths = staleDirs.map((dir) => {
    mkdirSync(dir, { recursive: true });
    const stalePath = resolve(dir, 'report.json');
    if (staleAsDirectory) mkdirSync(stalePath, { recursive: true });
    else writeFileSync(stalePath, `${stalePayload}\n`);
    return stalePath;
  });
  return { repo, contractPath, stalePaths };
}

test('AC-1: relatório stale customizado é apagado e nunca consumido, inclusive com projectRoot', async () => {
  for (const variant of [{}, { projectRoot: 'app' }]) {
    const fixture = await buildCustomReportFixture({
      titles: ['core base', 'core limite'],
      staleTitles: ['AC-1: stale', 'AC-2: stale'],
      ...variant,
    });
    try {
      const res = runProductCheck({ repositoryRoot: fixture.repo, contractPath: fixture.contractPath });
      const productTests = res.results.find((r) => r.name === 'product_tests');
      assert.equal(productTests?.code, 'TEST_COVERAGE_OR_INTEGRITY_FAILED', JSON.stringify(res.results));
      assert.ok(productTests?.details.some((d) => d.includes('Cenários do contrato ausentes')), JSON.stringify(productTests?.details));
      assert.ok(res.warnings.some((w) => w.includes('fallback AST')), JSON.stringify(res.warnings));
      for (const stalePath of fixture.stalePaths) assert.equal(existsSync(stalePath), false, stalePath);
    } finally {
      rmSync(fixture.repo, { recursive: true, force: true });
    }
  }
});

test('AC-2: sem relatório do runner, fallback AST legítimo aprova e stale errado some', async () => {
  const fixture = await buildCustomReportFixture({
    titles: ['AC-1: core base', 'AC-2: core limite'],
    staleTitles: ['zzz stale'],
  });
  try {
    const res = runProductCheck({ repositoryRoot: fixture.repo, contractPath: fixture.contractPath });
    assert.equal(res.results.find((r) => r.name === 'product_tests')?.code, 'PASS', JSON.stringify(res.results));
    assert.equal(res.ok, true, JSON.stringify(res.results));
    assert.ok(res.warnings.some((w) => w.includes('fallback AST')), JSON.stringify(res.warnings));
    for (const stalePath of fixture.stalePaths) assert.equal(existsSync(stalePath), false, stalePath);
  } finally {
    rmSync(fixture.repo, { recursive: true, force: true });
  }
});

test('AC-3: fiação testReportFile da própria repo emite relatório pela suíte completa', () => {
  const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'));
  const cfg = JSON.parse(readFileSync(resolve(rootDir, '.harness/config/project.json'), 'utf8'));
  assert.equal(cfg.testReportFile, '.harness/runtime/test-report.json');
  assert.deepEqual(cfg.testCommand, ['npm', 'test']);
  assert.equal(pkg.scripts['aegis:test'], 'node tools/run-tests.mjs');
  assert.equal(pkg.scripts['test'], 'node tools/run-tests.mjs');
  assert.equal(pkg.scripts['test:full'], 'node tools/run-tests.mjs');
  assert.equal(pkg.scripts['prepublishOnly'], 'node tools/run-tests.mjs');
  const runner = readFileSync(resolve(rootDir, 'tools/run-tests.mjs'), 'utf8');
  assert.ok(runner.includes('--test-concurrency=4'));
  assert.ok(runner.includes('--test-reporter-destination=.harness/runtime/test-report.json'));
  assert.ok(runner.includes("AEGIS_SUITE_SHARDED: '1'"));
  for (let shard = 0; shard < 4; shard += 1) assert.ok(runner.includes(`test_discovery_shard${shard}.test.mjs`));
  for (const name of [
    'friccoes_askesis.test.mjs', 'installer_pendencias.test.mjs', 'architecture_detection.test.mjs',
    'commit_layers.test.mjs', 'host_capabilities.test.mjs',
  ]) assert.ok(runner.includes(name), name);
  for (const name of ['aegis:test:workspace-skeleton', 'aegis:test:ts-resolver', 'aegis:test:issue-intake', 'aegis:test:discovery-and-cli', 'aegis:test:legacy-imports']) {
    assert.ok(pkg.scripts[name], name);
  }
});

test('AC-4: runner que escreve relatório fresco na corrida é consumido pelo caminho estruturado', async () => {
  const fixture = await buildCustomReportFixture({
    titles: ['core base', 'core limite'],
    staleTitles: ['zzz stale'],
    writeFreshReport: true,
  });
  try {
    const res = runProductCheck({ repositoryRoot: fixture.repo, contractPath: fixture.contractPath });
    assert.equal(res.results.find((r) => r.name === 'product_tests')?.code, 'PASS', JSON.stringify(res.results));
    assert.equal(res.ok, true, JSON.stringify(res.results));
    assert.equal(res.warnings.some((w) => w.includes('fallback AST')), false, JSON.stringify(res.warnings));
    for (const stalePath of fixture.stalePaths) assert.equal(existsSync(stalePath), true, stalePath);
  } finally {
    rmSync(fixture.repo, { recursive: true, force: true });
  }
});

test('P3 AC-1: isPlainObject vira predicado sem cast nem redundância e runtime preservado', () => {
  const probeDir = mkdtempSync(resolve(tmpdir(), 'aegis-p3-ac1-'));
  try {
    const probePath = resolve(probeDir, 'probe.mjs');
    const canonicalPath = resolve(rootDir, 'lib/lib/canonical_json.mjs');
    const probeLines = [
      `import { isPlainObject } from ${JSON.stringify(canonicalPath)};`,
      '/**',
      ' * @param {unknown} value',
      ' * @returns {Record<string, unknown> | null}',
      ' */',
      'export function narrowOrNull(value) {',
      '  return isPlainObject(value) ? value : null;',
      '}',
      '/**',
      ' * @param {unknown} value',
      ' * @returns {string}',
      ' */',
      'export function readKAsString(value) {',
      "  if (!isPlainObject(value)) return '';",
      '  /** @type {string} */',
      "  const k = value['k'];",
      '  return k;',
      '}',
    ];
    writeFileSync(probePath, `${probeLines.join('\n')}\n`, 'utf8');
    const program = ts.createProgram([probePath], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowJs: true,
      checkJs: true,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      forceConsistentCasingInFileNames: true,
    });
    const probeRealPath = realpathSync(probePath);
    const sameProbeFile = (fileName) => {
      const norm = (value) => {
        const resolved = resolve(value).replaceAll('\\', '/');
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      return norm(fileName) === norm(probePath) || norm(fileName) === norm(probeRealPath);
    };
    const probeDiagnostics = ts.getPreEmitDiagnostics(program).filter(
      (diagnostic) => diagnostic.file && sameProbeFile(diagnostic.file.fileName),
    );
    const describeDiagnostics = probeDiagnostics
      .map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
      .join(' | ');
    assert.equal(probeDiagnostics.length, 1, `esperado apenas o TS2322 da atribuição unknown->string no probe: ${describeDiagnostics}`);
    assert.equal(probeDiagnostics[0].code, 2322, describeDiagnostics);
    assert.match(ts.flattenDiagnosticMessageText(probeDiagnostics[0].messageText, ' '), /Type 'unknown' is not assignable to type 'string'/u);
    const assignLine = probeLines.findIndex((line) => line.includes("const k =")) + 1;
    assert.equal(
      probeDiagnostics[0].file.getLineAndCharacterOfPosition(probeDiagnostics[0].start ?? 0).line + 1,
      assignLine,
      'o único diagnóstico do probe deve estar na atribuição de value[\'k\'] a string (narrowOrNull compila sem erros)',
    );
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  class Widget {}
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(new Widget()), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject('x'), false);
  assert.equal(isPlainObject(42), false);
  assert.equal(isPlainObject(undefined), false);
  assert.equal(isPlainObject(() => {}), false);
  const arrayEnv = Object.assign([], { PATH: '/usr/bin', FOO: '1' });
  assert.deepEqual(buildSanitizedEnv(null, { baseEnv: arrayEnv }), {}, 'baseEnv array com PATH próprio deve ser ignorado');
  assert.deepEqual(buildSanitizedEnv(arrayEnv, { baseEnv: {} }), {}, 'overrides array com PATH/FOO próprios deve ser ignorado');
  assert.deepEqual(buildSanitizedEnv('bad', { baseEnv: 'bad' }), {}, 'baseEnv/overrides string devem ser ignorados');
});

test('AC-2: ast_adapters estreita startLine/endLine de unknown via adaptador externo .rs e falha fechado', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-p3-ac2-narrow-'));
  try {
    const adapterPath = resolve(dir, 'rs_adapter.mjs');
    const baseSymbol = {
      name: 'run_engine',
      kind: 'FUNCTION',
      exported: true,
      signature: 'pub fn run_engine() -> i32',
    };
    const writeAdapter = (startLine, endLine) => {
      writeFileSync(adapterPath, [
        "import { readFileSync } from 'node:fs';",
        "import process from 'node:process';",
        "const req = JSON.parse(readFileSync(0, 'utf8'));",
        `const symbol = ${JSON.stringify({ ...baseSymbol, startLine, endLine })};`,
        'const files = {};',
        'for (const f of req.files) {',
        '  files[f.path] = { ok: true, symbols: [symbol], imports: [], identifiers: {} };',
        '}',
        "process.stdout.write(JSON.stringify({ schema: 'aegis.ast_adapter.v1', files }));",
      ].join('\n'));
    };
    const rustCode = 'pub fn run_engine() -> i32 {\n    42\n}\n';
    const runCase = (startLine, endLine) => {
      writeAdapter(startLine, endLine);
      return analyzeSingleFileWithAstAdapter('pkg/lib.rs', rustCode, {
        astAdapters: { '.rs': [process.execPath, adapterPath] },
      });
    };

    const valid = runCase(1, 3);
    assert.equal(valid?.ok, true, JSON.stringify(valid));
    assert.deepEqual(valid?.symbols, [{
      path: 'pkg/lib.rs',
      name: 'run_engine',
      kind: 'FUNCTION',
      startLine: 1,
      endLine: 3,
      exported: true,
      signature: 'pub fn run_engine() -> i32',
    }]);

    for (const [label, startLine, endLine] of [
      ['startLine string', '1', 3],
      ['startLine zero', 0, 3],
      ['startLine fracionário', 1.5, 3],
      ['endLine string', 1, '3'],
      ['endLine menor que startLine', 2, 1],
    ]) {
      assert.equal(runCase(startLine, endLine), null, label);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 AC-2: stale inseguro emite aviso específico, limpo não emite e substituição em corrida não é consumida', async () => {
  const specific = 'stale não foi removido com segurança';
  const generic = 'sem relatório JSON estruturado';

  const dirFixture = await buildCustomReportFixture({
    titles: ['AC-1: core base', 'AC-2: core limite'],
    staleTitles: ['zzz stale'],
    staleAsDirectory: true,
  });
  try {
    const res = runProductCheck({ repositoryRoot: dirFixture.repo, contractPath: dirFixture.contractPath });
    assert.equal(res.results.find((r) => r.name === 'product_tests')?.code, 'PASS', JSON.stringify(res.results));
    assert.equal(res.ok, true, JSON.stringify(res.results));
    const specificIdx = res.warnings.findIndex((w) => w.includes(specific));
    const genericIdx = res.warnings.findIndex((w) => w.includes(generic));
    assert.notEqual(specificIdx, -1, JSON.stringify(res.warnings));
    assert.notEqual(genericIdx, -1, JSON.stringify(res.warnings));
    assert.ok(specificIdx < genericIdx, `aviso específico deve preceder o genérico: ${JSON.stringify(res.warnings)}`);
    assert.equal(existsSync(dirFixture.stalePaths[0]), true, 'diretório stale deve ser preservado');
  } finally {
    rmSync(dirFixture.repo, { recursive: true, force: true });
  }

  const cleanFixture = await buildCustomReportFixture({
    titles: ['AC-1: core base', 'AC-2: core limite'],
    staleTitles: ['zzz stale'],
  });
  try {
    const res = runProductCheck({ repositoryRoot: cleanFixture.repo, contractPath: cleanFixture.contractPath });
    assert.equal(res.results.find((r) => r.name === 'product_tests')?.code, 'PASS', JSON.stringify(res.results));
    assert.equal(res.ok, true, JSON.stringify(res.results));
    assert.equal(res.warnings.some((w) => w.includes(specific)), false, JSON.stringify(res.warnings));
    assert.ok(res.warnings.some((w) => w.includes(generic)), JSON.stringify(res.warnings));
    for (const stalePath of cleanFixture.stalePaths) assert.equal(existsSync(stalePath), false, stalePath);
  } finally {
    rmSync(cleanFixture.repo, { recursive: true, force: true });
  }

  const replacedFixture = await buildCustomReportFixture({
    titles: ['core base', 'core limite'],
    staleTitles: ['zzz stale'],
    staleAsDirectory: true,
    replaceStaleDirWithFreshReport: true,
  });
  try {
    const res = runProductCheck({ repositoryRoot: replacedFixture.repo, contractPath: replacedFixture.contractPath });
    const productTests = res.results.find((r) => r.name === 'product_tests');
    assert.equal(productTests?.code, 'TEST_COVERAGE_OR_INTEGRITY_FAILED', JSON.stringify(res.results));
    assert.ok(productTests?.details.some((d) => d.includes('Cenários do contrato ausentes')), JSON.stringify(productTests?.details));
    assert.ok(res.warnings.some((w) => w.includes(specific)), JSON.stringify(res.warnings));
    assert.equal(JSON.parse(readFileSync(replacedFixture.stalePaths[0], 'utf8')).schema, 'aegis.test_report.v1', 'runner deve ter substituído o diretório por relatório fresco');
  } finally {
    rmSync(replacedFixture.repo, { recursive: true, force: true });
  }
});

test('P3 AC-3: safe_fs bloqueia raiz e diretório em escrita/remoção e aceita arquivo regular', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-p3-ac3-'));
  try {
    mkdirSync(resolve(repo, 'sub'), { recursive: true });
    await assert.rejects(
      () => writeFileAtomicSafe(repo, 'x', { repositoryRoot: repo }),
      /unsafe_write_path:root_target/u,
    );
    await assert.rejects(
      () => writeFileAtomicSafe(resolve(repo, 'sub'), 'x', { repositoryRoot: repo }),
      /unsafe_write_path:target_is_directory/u,
    );
    assert.deepEqual(
      removeSafePath(resolve(repo, 'sub'), { repositoryRoot: repo, recursive: false, throwOnUnsafe: false }),
      { status: 'UNSAFE_PATH', removed: false },
    );
    assert.equal(existsSync(resolve(repo, 'sub')), true);
    assert.throws(
      () => removeSafePath(resolve(repo, 'sub'), { repositoryRoot: repo, recursive: false, throwOnUnsafe: true }),
      /unsafe_remove_path:target_is_directory/u,
    );
    assert.equal(existsSync(resolve(repo, 'sub')), true);
    assert.deepEqual(
      removeSafePath(repo, { repositoryRoot: repo, throwOnUnsafe: false }),
      { status: 'UNSAFE_PATH', removed: false },
    );
    await writeFileAtomicSafe(resolve(repo, 'probe.txt'), 'ok\n', { repositoryRoot: repo });
    assert.equal(readFileSync(resolve(repo, 'probe.txt'), 'utf8'), 'ok\n');
    assert.deepEqual(
      removeSafePath(resolve(repo, 'probe.txt'), { repositoryRoot: repo, recursive: false }),
      { status: 'OK', removed: true },
    );
    assert.equal(existsSync(resolve(repo, 'probe.txt')), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
