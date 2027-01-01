import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { analyzeProjectForInit } from './project_onboarding.mjs';
import { formatProjectAuditSummary } from './check_stamp.mjs';

function fixture(pkg, { eslintConfig = true, eslintBin = false } = {}) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-installer-pend-'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src/app.ts'), 'export const x: number = 1;\n');
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  if (eslintConfig) writeFileSync(join(repo, 'eslint.config.mjs'), 'export default [];\n');
  if (eslintBin) {
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    const bin = join(repo, 'node_modules/.bin/eslint');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
  }
  return repo;
}

test('lint órfão: binário trazido pelo Aegis não ancora config sem eslint declarado (Askesis)', () => {
  const repo = fixture(
    { name: 'askesis-like', scripts: { lint: 'npm run typecheck', typecheck: 'tsc --noEmit' }, devDependencies: { typescript: '^5' } },
    { eslintBin: true },
  );
  try {
    const plan = analyzeProjectForInit(repo, { env: {} });
    assert.deepEqual(plan.projectConfig.lintCommand, ['npm', 'run', 'lint']);
    assert.ok(plan.warnings.some((w) => /órfã/u.test(w) && /NÃO executada/u.test(w)), plan.warnings.join(' | '));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('lint órfão sem script lint: nenhum lintCommand inventado, aviso presente', () => {
  const repo = fixture({ name: 'x', devDependencies: { typescript: '^5' } }, { eslintBin: true });
  try {
    const plan = analyzeProjectForInit(repo, { env: {} });
    assert.equal(plan.projectConfig.lintCommand, undefined);
    assert.ok(plan.warnings.some((w) => /órfã/u.test(w)));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('eslint declarado ancora: dep ou script lint com eslint roda a config do projeto', () => {
  for (const pkg of [
    { name: 'a', devDependencies: { eslint: '^9' } },
    { name: 'b', scripts: { lint: 'eslint .' } },
  ]) {
    const repo = fixture(pkg);
    try {
      const plan = analyzeProjectForInit(repo, { env: {} });
      assert.deepEqual(plan.projectConfig.lintCommand, ['npx', 'eslint', '--config', 'eslint.config.mjs', '.']);
      assert.ok(!plan.warnings.some((w) => /órfã/u.test(w)));
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }
});

test('init sucesso: próximos passos arquitetura + commit + chave do Detector no CLI', () => {
  const repo = fixture({ name: 'x', scripts: { lint: 'npm run typecheck' } }, { eslintBin: true });
  const home = mkdtempSync(resolve(tmpdir(), 'aegis-installer-home-'));
  try {
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex/config.toml'), 'model = "gpt-x"\n');
    const drop = new Set(['OPENCODE', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CLAUDECODE', 'CLAUDE_CODE', 'CURSOR_AGENT', 'OPENCODE_API_KEY']);
    const env = Object.fromEntries(Object.entries({ ...process.env, AEGIS_ROOT: repo, AEGIS_MCP_HOME: home }).filter(([key]) => !drop.has(key)));
    const cli = resolve(import.meta.dirname, '..', 'aegis_cli.mjs');
    const run = spawnSync(process.execPath,
      [cli, 'init', '--yes', '--no-audit', '--detector', 'deepseek-v4.1-flash', '--robot', 'glm-5.3', '--detector-api-key-env', 'OPENCODE_API_KEY'],
      { cwd: repo, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Revise a planta em rascunho/u);
    assert.match(run.stdout, /rascunho não vira lei/u);
    assert.match(run.stdout, /Camada 3 \(intimidade desta máquina, nunca commitar\)/u);
    assert.match(run.stdout, /Commite agora só a config do projeto/u);
    assert.doesNotMatch(run.stdout, /Commite a instalação/u);
    assert.match(run.stdout, /MCP: pulado (?:— nenhuma IDE detectada|\(IDE muse detectada sem MCP\))/u);
    assert.match(run.stdout, /Ação necessária: env OPENCODE_API_KEY não definida/u);
    assert.match(run.stdout, /órfã/u);
    assert.doesNotMatch(readFileSync(join(home, '.codex/config.toml'), 'utf8'), /mcp_servers\.aegis/u);
    const cfg = JSON.parse(readFileSync(join(repo, '.harness/config/project.json'), 'utf8'));
    assert.deepEqual(cfg.lintCommand, ['npm', 'run', 'lint']);
    assert.equal(JSON.stringify(cfg).includes('OPENCODE_API_KEY'), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('diabo: JSON de sucesso expõe avisos órfã/chave e re-init migra lintCommand órfão preservado', () => {
  const repo = fixture({ name: 'x', scripts: { lint: 'npm run typecheck' } }, { eslintBin: true });
  const home = mkdtempSync(resolve(tmpdir(), 'aegis-installer-home2-'));
  try {
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, '.harness/config'), { recursive: true });
    writeFileSync(join(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['src'], lintCommand: ['npx', 'eslint', '--config', 'eslint.config.mjs', '.'],
    }));
    const env = { ...process.env, AEGIS_ROOT: repo, AEGIS_MCP_HOME: home };
    for (const k of ['OPENCODE', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CLAUDECODE', 'CLAUDE_CODE', 'CURSOR_AGENT', 'OPENCODE_API_KEY']) delete env[k];
    const cli = resolve(import.meta.dirname, '..', 'aegis_cli.mjs');
    const run = spawnSync(process.execPath,
      [cli, 'init', '--yes', '--json', '--no-audit', '--detector', 'deepseek-v4.1-flash', '--robot', 'glm-5.3', '--detector-api-key-env', 'OPENCODE_API_KEY'],
      { cwd: repo, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '');
    assert.ok(payload.warnings.some((w) => /órfã/u.test(w)), JSON.stringify(payload.warnings));
    assert.ok(payload.detector.some((l) => /Ação necessária/u.test(l)));
    assert.ok(payload.nextSteps.some((s) => /Commite agora só a config do projeto/u.test(s)));
    assert.ok(payload.commitLayers.waitApproval.includes('ARCHITECTURE.md'));
    assert.ok(!payload.commitLayers.commitNow.includes('ARCHITECTURE.md'));
    assert.deepEqual(payload.localOnly, ['.harness/local.json']);
    const cfg = JSON.parse(readFileSync(join(repo, '.harness/config/project.json'), 'utf8'));
    assert.deepEqual(cfg.lintCommand, ['npm', 'run', 'lint']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('diabo: IDE ambígua não escreve MCP global e diz ambígua, não nenhuma', () => {
  const repo = fixture({ name: 'x' }, { eslintConfig: false });
  const home = mkdtempSync(resolve(tmpdir(), 'aegis-installer-home3-'));
  try {
    mkdirSync(join(repo, '.opencode'), { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), '# x\n');
    mkdirSync(join(home, '.config/opencode'), { recursive: true });
    const env = { ...process.env, AEGIS_ROOT: repo, AEGIS_MCP_HOME: home };
    for (const k of ['OPENCODE', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CLAUDECODE', 'CLAUDE_CODE', 'CURSOR_AGENT']) delete env[k];
    const cli = resolve(import.meta.dirname, '..', 'aegis_cli.mjs');
    const run = spawnSync(process.execPath, [cli, 'init', '--dry-run', '--json'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '');
    assert.equal(payload.mcp.skipReason, 'ambiguous_ide');
    assert.deepEqual(payload.mcp.plan, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('baseline: auditoria da instalação rotula apontamento antigo, não erro novo', () => {
  const audit = {
    summary: { filesAnalyzed: 45, errors: 301, warnings: 281, staticViolations: 0 },
    staticChecks: { violations: [] },
    eslint: { status: 'ok', byRule: [], byFile: [] },
  };
  const base = formatProjectAuditSummary(audit, { baseline: true }).join('\n');
  assert.match(base, /baseline pré-instalação: já existia antes, não é erro novo nem bloqueia/u);
  assert.match(base, /301 apontamento\(s\) nível erro/u);
  assert.doesNotMatch(base, /301 erro\(s\)/u);
  const atual = formatProjectAuditSummary(audit).join('\n');
  assert.match(atual, /foto atual do repo \(não distingue novo de antigo/u);
});

test('close sem selo barra antes de stagear qualquer arquivo', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-close-sem-selo-'));
  try {
    mkdirSync(join(repo, '.harness/runtime'), { recursive: true });
    mkdirSync(join(repo, '.harness/config'), { recursive: true });
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'tests'), { recursive: true });
    writeFileSync(join(repo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src', 'tests'] }));
    writeFileSync(join(repo, 'src/merge.ts'), 'export const merge = (a, b) => b;\n');
    writeFileSync(join(repo, 'tests/merge.test.ts'), 'import { merge } from "../src/merge.ts";\n');
    writeFileSync(join(repo, '.harness/runtime/contract.json'), JSON.stringify({
      authorizedFiles: ['src/merge.ts', 'tests/merge.test.ts'],
      scope: ['merge usa o mais recente'],
      scenarios: [
        ['main', 'recente vence', 'dois aparelhos', 'sincroniza', 'campo recente'],
        ['boundary', 'campo só num lado', 'um lado sem campo', 'sincroniza', 'preserva campo'],
      ],
    }));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base'], { cwd: repo });
    writeFileSync(join(repo, 'src/merge.ts'), 'export const merge = (a, b) => a;\n');
    const cli = resolve(import.meta.dirname, '..', 'aegis_cli.mjs');
    const run = spawnSync(process.execPath, [cli, 'close', '--json'],
      { cwd: repo, env: { ...process.env, AEGIS_ROOT: repo }, encoding: 'utf8' });
    assert.notEqual(run.status, 0, run.stdout + run.stderr);
    const payload = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '');
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'CONTRACT_STAMP_MISSING');
    assert.match(payload.errors.join(' '), /Nada foi stageado/u);
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' });
    assert.equal(staged.trim(), '', `close sem selo stageou: ${staged}`);
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    assert.match(status, /^ M src\/merge\.ts$/mu);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
