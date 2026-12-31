import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseContractJson } from './contract_json.mjs';
import { validateReviewStamp, verifyContract, writeReviewStamp } from './contract_verifier.mjs';
import { isAegisInstallOnlyChange } from './scope_guard.mjs';

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-friccoes-'));
  mkdirSync(join(root, '.harness/runtime'), { recursive: true });
  mkdirSync(join(root, '.harness/config'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src', 'tests'] }));
  writeFileSync(join(root, 'src/merge.ts'), 'export const merge = (a, b) => b;\n');
  writeFileSync(join(root, 'tests/merge.test.ts'), 'import { merge } from "../src/merge.ts";\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base'], { cwd: root });
  return root;
}
const decision = (files) => ({
  authorizedFiles: files,
  scope: ['merge usa o mais recente'],
  scenarios: [
    ['main', 'recente vence', 'dois aparelhos', 'sincroniza', 'campo recente'],
    ['boundary', 'campo só num lado', 'um lado sem campo', 'sincroniza', 'preserva campo'],
  ],
});

test('fricção 2: contrato só com código não sela; com teste sela', () => {
  const root = repo();
  const contractPath = resolve(root, '.harness/runtime/contract.md');
  writeFileSync(resolve(root, '.harness/runtime/contract.json'), JSON.stringify(decision(['src/merge.ts'])));
  const bad = verifyContract({ repositoryRoot: root, contractPath });
  assert.equal(bad.ok, false);
  assert.ok(bad.diagnostics.some((d) => d.code === 'CONTRACT_MISSING_TEST_FILE'));
  writeFileSync(resolve(root, '.harness/runtime/contract.json'), JSON.stringify(decision(['src/merge.ts', 'tests/merge.test.ts'])));
  assert.equal(verifyContract({ repositoryRoot: root, contractPath }).ok, true);
});

test('fricção 1: FAIL do revisor registra e bloqueia, nunca atesta', async () => {
  const root = repo();
  const data = parseContractJson(JSON.stringify(decision(['src/merge.ts', 'tests/merge.test.ts']))).data;
  writeFileSync(resolve(root, '.harness/runtime/contract.json'), JSON.stringify(decision(['src/merge.ts', 'tests/merge.test.ts'])));
  const stampPath = resolve(root, '.harness/runtime/contract-review.json');
  await writeReviewStamp({ stampPath, contractData: data, verdict: 'FAIL', repositoryRoot: root });
  const check = validateReviewStamp({ repositoryRoot: root, contractPath: resolve(root, '.harness/runtime/contract.md'), stampPath });
  assert.equal(check.ok, false);
  assert.equal(check.code, 'REVIEW_FAILED');
  assert.equal(check.status, 'INVALID');
});

test('fricção 3: install só do Aegis isento; outro pacote não', () => {
  const root = repo();
  const pkg = { name: 'app', devDependencies: { '@farifran/aegis': 'github:farifran/aegis-kiss#abc1234', vitest: '^4.0.0' } };
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  execFileSync('git', ['add', 'package.json'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'pkg'], { cwd: root });
  pkg.devDependencies['@farifran/aegis'] = 'file:../farifran-aegis-0.1.0.tgz';
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  assert.equal(isAegisInstallOnlyChange(root, 'package.json'), true);
  pkg.devDependencies.vitest = '^5.0.0';
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  assert.equal(isAegisInstallOnlyChange(root, 'package.json'), false);
  pkg.devDependencies.vitest = '^4.0.0';
  pkg.devDependencies['@farifran/aegis'] = 'github:evil/aegis-kiss';
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  assert.equal(isAegisInstallOnlyChange(root, 'package.json'), false);
});
