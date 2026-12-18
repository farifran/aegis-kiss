import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  buildCheckReport, formatCheckReportSummary, validateCheckReceipt,
} from '../../../lib/check_report.mjs';
import {
  computeCheckStateFingerprint, hasFreshCheckPassStamp, readFreshScenarioTrace, verifyStagedCheckPass, writeCheckPassStamp,
} from '../../../lib/check_stamp.mjs';
import {
  computeContractSemanticDigest, writeContractVerificationStamp,
} from '../../../lib/contract_verifier.mjs';
import {
  collectCheckTreeShas, computeStagedTreeSha, computeWorktreeTreeSha, resolveHeadTreeSha,
} from '../../../lib/git_tree.mjs';
import { runProductCheck } from '../../../lib/product_checker.mjs';
import { CHECK_PASS_STAMP_SCHEMA, CHECK_PASS_VALIDATOR_VERSION } from '../../../lib/protocol_manifest.mjs';
import { initGitRepo } from '../_helpers.mjs';

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = resolve(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function createPhase2Repo(prefix) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\nignored/\n');
  writeFileSync(resolve(repo, '.harness/config/project.json'), '{"sourceRoots":["src"]}\n');
  writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 1;\n');
  writeFileSync(resolve(repo, 'src/b.js'), 'export const b = 2;\n');
  writeFileSync(resolve(repo, 'src/old.js'), 'export const oldName = 1;\n');
  writeFileSync(resolve(repo, '.harness/runtime/contract.md'), 'contract\n');
  initGitRepo(repo, { stdio: 'ignore' });
  return repo;
}

function prepareDirtyTree(repo) {
  writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 10;\n');
  writeFileSync(resolve(repo, 'src/staged.js'), 'export const s = 1;\n');
  git(repo, ['add', 'src/staged.js']);
  writeFileSync(resolve(repo, 'src/staged.js'), 'export const s = 2;\n');
  writeFileSync(resolve(repo, 'src/new.js'), 'export const n = 1;\n');
  rmSync(resolve(repo, 'src/old.js'));
  symlinkSync('a.js', resolve(repo, 'src/link.js'));
  writeFileSync(resolve(repo, 'src/run.sh'), '#!/bin/sh\necho ok\n');
  chmodSync(resolve(repo, 'src/run.sh'), 0o755);
  mkdirSync(resolve(repo, 'ignored'), { recursive: true });
  writeFileSync(resolve(repo, 'ignored/x.txt'), 'ignored\n');
  writeFileSync(resolve(repo, '.harness/runtime/extra.json'), '{}\n');
}

function configureHookAndFilter(repo, markerDir) {
  const hookMarker = resolve(markerDir, 'hook-fired');
  const filterMarker = resolve(markerDir, 'filter-fired');
  mkdirSync(resolve(repo, '.git/hooks'), { recursive: true });
  const hookScript = resolve(repo, '.git/hooks/post-index-change');
  writeFileSync(hookScript, `#!/bin/sh\necho fired > ${JSON.stringify(hookMarker)}\n`);
  chmodSync(hookScript, 0o755);
  const filterScript = resolve(repo, '.git/evil-filter.sh');
  writeFileSync(filterScript, `#!/bin/sh\necho fired > ${JSON.stringify(filterMarker)}\ncat\n`);
  chmodSync(filterScript, 0o755);
  git(repo, ['config', 'filter.evil.clean', filterScript]);
  writeFileSync(resolve(repo, '.gitattributes'), '*.js filter=evil\n');
  return { hookMarker, filterMarker };
}

function assertDirtyTreeIsolated(repo, treeSha) {
  const indexNow = readFileSync(resolve(repo, '.git/index'));
  const objectsNow = listFiles(resolve(repo, '.git/objects'));
  assert.equal(computeWorktreeTreeSha({ repositoryRoot: repo }), treeSha);
  assert.deepEqual(readFileSync(resolve(repo, '.git/index')), indexNow, 'índice real não pode mudar');
  assert.deepEqual(listFiles(resolve(repo, '.git/objects')), objectsNow, 'objetos reais não podem mudar');
}

test('AC-1: git_tree usa plumbing real, neutraliza hooks/filtros e respeita teto/bordas', () => {
  const repo = createPhase2Repo('aegis-p2-tree-');
  const markerDir = mkdtempSync(resolve(tmpdir(), 'aegis-p2-markers-'));
  try {
    const headTree = resolveHeadTreeSha(repo);
    assert.equal(headTree, git(repo, ['rev-parse', 'HEAD^{tree}']));
    prepareDirtyTree(repo);
    const treeSha = computeWorktreeTreeSha({ repositoryRoot: repo });
    const stagedSha = computeStagedTreeSha({ repositoryRoot: repo });
    assert.match(String(treeSha), /^[0-9a-f]{40}$/u);
    assert.match(String(stagedSha), /^[0-9a-f]{40}$/u);
    assert.deepEqual(collectCheckTreeShas({ repositoryRoot: repo }), { ok: true, treeSha, stagedTreeSha: stagedSha });
    assert.notEqual(treeSha, headTree);
    assert.notEqual(treeSha, stagedSha);
    assertDirtyTreeIsolated(repo, treeSha);

    const markers = configureHookAndFilter(repo, markerDir);
    writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 11;\n');
    assert.equal(typeof computeWorktreeTreeSha({ repositoryRoot: repo }), 'string');
    assert.equal(existsSync(markers.hookMarker), false, 'post-index-change hook não deve rodar');
    assert.equal(existsSync(markers.filterMarker), false, 'clean filter do repo não deve rodar');
    rmSync(resolve(repo, '.gitattributes'));
    writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 10;\n');

    writeFileSync(resolve(repo, 'src/big.bin'), 'Z'.repeat(128));
    assert.equal(computeWorktreeTreeSha({ repositoryRoot: repo, maxDirtyBytes: 32 }), null);
    rmSync(resolve(repo, 'src/big.bin'));
    assert.equal(computeWorktreeTreeSha({ repositoryRoot: repo }), treeSha);
    git(repo, ['add', '-A', '--', '.']);
    assert.equal(git(repo, ['write-tree']), treeSha, 'treeSha deve bater com git write-tree real');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(markerDir, { recursive: true, force: true });
  }
});

function writeValidSealedContract(repo) {
  const contractPath = resolve(repo, '.harness/runtime/contract.md');
  const verifiedPath = resolve(repo, '.harness/runtime/contract-verified.json');
  const contractText = [
    '## Escopo', '- Alterar src/a.js e src/staged.js.', '## Arquivos', '- `src/a.js`', '- `src/staged.js`',
    '## Casos de prova', '### AC-1: a', '- Dado: a', '- Quando: b', '- Então: c',
    '### AC-2: b', '- Dado: d', '- Quando: e', '- Então: f',
  ].join('\n') + '\n';
  writeFileSync(contractPath, contractText);
  const baseCommitSha = git(repo, ['rev-parse', 'HEAD']);
  const stampPromise = writeContractVerificationStamp({
    stampPath: verifiedPath,
    contractText,
    sourceRoots: ['src'],
    authorizedPaths: ['src/a.js', 'src/staged.js'],
    baseCommitSha,
    repositoryRoot: repo,
  });
  return { stampPromise, contractPath, verifiedPath, contractText, baseCommitSha };
}

test('AC-2: check stamp v3 grava campos semânticos, árvore e staging content-addressed', async () => {
  const repo = createPhase2Repo('aegis-p2-stamp-');
  const markerDir = mkdtempSync(resolve(tmpdir(), 'aegis-p2-stamp-markers-'));
  try {
    const contract = writeValidSealedContract(repo);
    await contract.stampPromise;
    const lastCheckPath = resolve(repo, '.harness/runtime/last-check.json');
    writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 10;\n');
    const wrote = await writeCheckPassStamp({
      repositoryRoot: repo,
      contractPath: contract.contractPath,
      contractVerifiedPath: contract.verifiedPath,
      stampPath: lastCheckPath,
    });
    assert.equal(wrote, true);
    const parsed = JSON.parse(readFileSync(lastCheckPath, 'utf8'));
    assert.equal(parsed.schema, CHECK_PASS_STAMP_SCHEMA);
    assert.equal(parsed.validatorVersion, CHECK_PASS_VALIDATOR_VERSION);
    assert.equal(parsed.treeSha, computeWorktreeTreeSha({ repositoryRoot: repo }));
    assert.equal(parsed.contractSemanticDigest, computeContractSemanticDigest(contract.contractText));
    assert.equal(parsed.baseCommitSha, contract.baseCommitSha);
    assert.match(parsed.architectureDigest, /^[0-9a-f]{64}$/u);
    assert.equal(parsed.headSha, git(repo, ['rev-parse', 'HEAD']));
    assert.equal(typeof parsed.stateDigest, 'string');
    const args = { repositoryRoot: repo, contractPath: contract.contractPath, contractVerifiedPath: contract.verifiedPath, stampPath: lastCheckPath };
    assert.equal(computeCheckStateFingerprint({ repositoryRoot: repo, contractPath: contract.contractPath, contractVerifiedPath: contract.verifiedPath }), parsed.stateDigest);

    const markers = configureHookAndFilter(repo, markerDir);
    assert.deepEqual(readFreshScenarioTrace({ ...args, scenarioTrace: [] }), null);
    assert.equal(existsSync(markers.hookMarker), false);
    assert.equal(existsSync(markers.filterMarker), false);
    rmSync(resolve(repo, '.gitattributes'));

    writeFileSync(contract.contractPath, `${contract.contractText}\n<!-- comentário cosmético -->\n`);
    assert.equal(hasFreshCheckPassStamp(args), true);
    writeFileSync(contract.contractPath, contract.contractText.replace('Alterar src/a.js e src/staged.js.', 'Alterar src/a.js, src/staged.js e contrato.'));
    assert.equal(hasFreshCheckPassStamp(args), false);
    writeFileSync(contract.contractPath, contract.contractText);
    writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 11;\n');
    assert.equal(hasFreshCheckPassStamp(args), false);
    writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 10;\n');
    git(repo, ['add', 'src']);
    assert.equal(hasFreshCheckPassStamp(args), true);
    assert.equal(verifyStagedCheckPass(args).ok, true);
    assert.equal(await writeCheckPassStamp({ ...args, expectedTreeSha: '0'.repeat(40) }), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(markerDir, { recursive: true, force: true });
  }
});

function buildReportFor(repo, contract) {
  return buildCheckReport({
    repositoryRoot: repo,
    contractPath: contract.contractPath,
    lastCheckPath: resolve(repo, '.harness/runtime/last-check.json'),
    reviewStampPath: resolve(repo, '.harness/runtime/contract-review.json'),
    contractVerifiedPath: contract.verifiedPath,
  });
}

test('AC-3: report deriva treeSha do HEAD e recibo v3 falha fechado em divergência/ausência', async () => {
  const repo = createPhase2Repo('aegis-p2-report-');
  try {
    const contract = writeValidSealedContract(repo);
    await contract.stampPromise;
    writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 10;\n');
    const lastCheckPath = resolve(repo, '.harness/runtime/last-check.json');
    assert.equal(await writeCheckPassStamp({
      repositoryRoot: repo, contractPath: contract.contractPath, contractVerifiedPath: contract.verifiedPath, stampPath: lastCheckPath,
    }), true);
    git(repo, ['add', 'src']);
    git(repo, ['commit', '-qm', 'work']);
    const report = buildReportFor(repo, contract);
    assert.equal(report.head.treeSha, resolveHeadTreeSha(repo));
    assert.equal(report.lastCheck.treeSha, report.head.treeSha);
    assert.equal(report.lastCheck.treeMatchesHead, true);
    assert.ok(report.limits.some((line) => line.includes('corresponde ao commit')));
    const validReceipt = validateCheckReceipt({
      receipt: report, headSha: report.head.sha, architectureDigest: report.architectureDigest, headTreeSha: resolveHeadTreeSha(repo),
    });
    assert.equal(validReceipt.ok, true, JSON.stringify(validReceipt));
    writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 11;\n');
    git(repo, ['add', 'src/a.js']);
    git(repo, ['commit', '-qm', 'advance']);
    const stale = buildReportFor(repo, contract);
    assert.equal(stale.lastCheck.treeMatchesHead, false);
    assert.ok(stale.limits.some((line) => line.includes('não afirma correspondência')));
    assert.equal(validateCheckReceipt({
      receipt: stale, headSha: stale.head.sha, architectureDigest: stale.architectureDigest, headTreeSha: resolveHeadTreeSha(repo),
    }).ok, false);
    writeFileSync(lastCheckPath, `${JSON.stringify({
      schema: CHECK_PASS_STAMP_SCHEMA, treeSha: null, stateDigest: 'a'.repeat(64), scenarioTrace: [],
    })}\n`);
    const missingTree = buildReportFor(repo, contract);
    assert.equal(validateCheckReceipt({
      receipt: missingTree, headSha: missingTree.head.sha, architectureDigest: missingTree.architectureDigest,
    }).ok, false);
    writeFileSync(lastCheckPath, `${JSON.stringify({ schema: 'aegis.check_pass.v2', stateDigest: 'a'.repeat(64), scenarioTrace: [] })}\n`);
    const legacy = buildReportFor(repo, contract);
    assert.equal(legacy.lastCheck.treeSha, null);
    assert.equal(legacy.lastCheck.treeMatchesHead, null);
    assert.ok(formatCheckReportSummary(legacy).includes('não afirma correspondência com o HEAD'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function createBracketRepo(repo) {
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\n');
  writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
    sourceRoots: ['src'], typecheckCommand: null,
    lintCommand: ['node', '-e', "require('node:fs').appendFileSync('src/a.js','// mutated\\n')"],
    testCommand: ['node', '--test', 'src/a.test.js'],
  }));
  writeFileSync(resolve(repo, 'src/a.js'), 'export function a() { return 1; }\n');
  writeFileSync(resolve(repo, 'src/a.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from './a.js';\ntest('AC-1: a', () => assert.equal(a() >= 1, true));\ntest('AC-2: b', () => assert.equal(a() > 0, true));\n");
  initGitRepo(repo, { stdio: 'ignore' });
  return resolve(repo, '.harness/runtime/contract.md');
}

test('AC-4: check estrito faz bracket pré/pós treeSha e falha se o worktree mudar durante o check', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-p2-bracket-'));
  try {
    const contractPath = createBracketRepo(repo);
    const verifiedPath = resolve(repo, '.harness/runtime/contract-verified.json');
    const contractText = [
      '## Escopo', '- Alterar src/a.js.', '## Arquivos', '- `src/a.js`', '- `src/a.test.js`',
      '## Casos de prova', '### AC-1: a', '- Dado: a', '- Quando: b', '- Então: c',
      '### AC-2: b', '- Dado: d', '- Quando: e', '- Então: f',
    ].join('\n') + '\n';
    writeFileSync(contractPath, contractText);
    await writeContractVerificationStamp({
      stampPath: verifiedPath, contractText, sourceRoots: ['src'], authorizedPaths: ['src/a.js', 'src/a.test.js'],
      baseCommitSha: git(repo, ['rev-parse', 'HEAD']), repositoryRoot: repo,
    });
    writeFileSync(resolve(repo, 'src/a.js'), 'export function a() { return 2; }\n');
    const report = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(report.ok, false);
    assert.ok(report.results.some((r) => r.code === 'CHECK_STATE_CHANGED'), JSON.stringify(report.results));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: git_tree funciona em linked worktree e caminho com dois-pontos', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'aegis-p2-wt-'));
  try {
    const main = resolve(base, 'repo:colon');
    const linked = resolve(base, 'linked');
    mkdirSync(main, { recursive: true });
    writeFileSync(resolve(main, 'a.txt'), 'a\n');
    initGitRepo(main, { stdio: 'ignore' });
    git(main, ['worktree', 'add', '-q', '-b', 'wt-p2', linked]);
    writeFileSync(resolve(linked, 'a.txt'), 'b\n');
    const headTree = resolveHeadTreeSha(linked);
    const treeSha = computeWorktreeTreeSha({ repositoryRoot: linked });
    const stagedSha = computeStagedTreeSha({ repositoryRoot: linked });
    assert.match(String(treeSha), /^[0-9a-f]{40}$/u);
    assert.equal(stagedSha, headTree);
    git(linked, ['add', '-A', '--', '.']);
    assert.equal(git(linked, ['write-tree']), treeSha);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
