import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { applyMcpPlan, detectMcpTargets, executeInstallMcpCommand, planMcpInstall } from '../../../lib/mcp_installer.mjs';

const COMMAND = ['node', '/opt/aegis/bin/aegis_mcp.mjs'];

function fixtureHome() {
  const home = mkdtempSync(resolve(tmpdir(), 'aegis-mcp-home-'));
  const projectRoot = mkdtempSync(resolve(tmpdir(), 'aegis-mcp-proj-'));
  const files = {
    opencode: join(home, '.config/opencode/opencode.json'),
    codex: join(home, '.codex/config.toml'),
    antigravity: join(home, '.gemini/antigravity/mcp_config.json'),
  };
  for (const path of Object.values(files)) mkdirSync(dirname(path), { recursive: true });
  writeFileSync(files.opencode, `${JSON.stringify({ theme: 'dark', mcp: { outro: { type: 'local', command: ['x'] } } }, null, 2)}\n`);
  writeFileSync(files.codex, 'model = "gpt-x"\n\n[mcp_servers.outro]\ncommand = "x"\n');
  writeFileSync(files.antigravity, `${JSON.stringify({ mcpServers: { outro: { command: 'x' } } }, null, 2)}\n`);
  return { home, projectRoot, files };
}

test('MCP-INSTALL AC-1: detecta as 3 IDEs e mescla só a entrada aegis preservando o resto', () => {
  const { home, projectRoot, files } = fixtureHome();
  try {
    assert.deepEqual(detectMcpTargets({ home, projectRoot }).map((t) => t.ide), ['opencode', 'codex', 'antigravity']);
    const results = applyMcpPlan(planMcpInstall({ home, projectRoot, command: COMMAND }));
    assert.deepEqual(results.map((r) => r.action), ['update', 'update', 'update']);
    assert.ok(results.every((r) => r.backup && existsSync(r.backup)));
    const opencode = JSON.parse(readFileSync(files.opencode, 'utf8'));
    assert.equal(opencode.theme, 'dark');
    assert.deepEqual(opencode.mcp.outro.command, ['x']);
    assert.deepEqual(opencode.mcp.aegis, { type: 'local', command: COMMAND, enabled: true });
    const codex = readFileSync(files.codex, 'utf8');
    assert.match(codex, /model = "gpt-x"/);
    assert.match(codex, /\[mcp_servers\.outro\]/);
    assert.match(codex, /\[mcp_servers\.aegis\]\ncommand = "node"\nargs = \["\/opt\/aegis\/bin\/aegis_mcp\.mjs"\]/);
    const antigravity = JSON.parse(readFileSync(files.antigravity, 'utf8'));
    assert.deepEqual(antigravity.mcpServers.outro, { command: 'x' });
    assert.deepEqual(antigravity.mcpServers.aegis, { command: 'node', args: ['/opt/aegis/bin/aegis_mcp.mjs'] });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('MCP-INSTALL AC-2: idempotente (2ª vez unchanged, sem novo backup) e uninstall remove só aegis', () => {
  const { home, projectRoot, files } = fixtureHome();
  try {
    applyMcpPlan(planMcpInstall({ home, projectRoot, command: COMMAND }));
    const backupsBefore = Object.values(files).map((f) => readdirSync(dirname(f)).filter((n) => n.includes('.bak-aegis-')).length);
    const again = applyMcpPlan(planMcpInstall({ home, projectRoot, command: COMMAND }));
    assert.deepEqual(again.map((r) => r.action), ['unchanged', 'unchanged', 'unchanged']);
    assert.deepEqual(
      Object.values(files).map((f) => readdirSync(dirname(f)).filter((n) => n.includes('.bak-aegis-')).length),
      backupsBefore,
    );
    applyMcpPlan(planMcpInstall({ home, projectRoot, command: COMMAND, uninstall: true }));
    assert.equal(JSON.parse(readFileSync(files.opencode, 'utf8')).mcp.aegis, undefined);
    assert.equal(JSON.parse(readFileSync(files.opencode, 'utf8')).theme, 'dark');
    assert.doesNotMatch(readFileSync(files.codex, 'utf8'), /mcp_servers\.aegis/);
    assert.match(readFileSync(files.codex, 'utf8'), /mcp_servers\.outro/);
    assert.equal(JSON.parse(readFileSync(files.antigravity, 'utf8')).mcpServers.aegis, undefined);
    const removedAgain = planMcpInstall({ home, projectRoot, command: COMMAND, uninstall: true });
    assert.ok(removedAgain.every((step) => step.action === 'unchanged'));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('MCP-INSTALL AC-3: dry-run e sem confirmação não gravam; --ide cria config onde não detecta', async () => {
  const home = mkdtempSync(resolve(tmpdir(), 'aegis-mcp-empty-'));
  const projectRoot = mkdtempSync(resolve(tmpdir(), 'aegis-mcp-proj-'));
  try {
    assert.deepEqual(detectMcpTargets({ home, projectRoot }), []);
    const dry = await executeInstallMcpCommand(['--ide', 'codex', '--home', home, '--dry-run', '--json'], { projectRoot });
    assert.equal(dry.applied, false);
    assert.equal(existsSync(join(home, '.codex/config.toml')), false);
    const refused = await executeInstallMcpCommand(['--ide', 'codex', '--home', home, '--json'], { projectRoot, confirm: async () => false });
    assert.equal(refused.applied, false);
    assert.equal(existsSync(join(home, '.codex/config.toml')), false);
    const applied = await executeInstallMcpCommand(['--ide', 'codex', '--home', home, '--yes', '--json'], { projectRoot });
    assert.equal(applied.applied, true);
    assert.match(readFileSync(join(home, '.codex/config.toml'), 'utf8'), /\[mcp_servers\.aegis\]/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('MCP-INSTALL AC-4: JSON inválido/JSONC não é sobrescrito', () => {
  const { home, projectRoot, files } = fixtureHome();
  try {
    writeFileSync(files.opencode, '{\n  // comentário jsonc\n  "mcp": {}\n}\n');
    assert.throws(() => planMcpInstall({ home, projectRoot, command: COMMAND }), /mcp_config_invalid_json/);
    assert.match(readFileSync(files.opencode, 'utf8'), /comentário jsonc/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('MCP-INSTALL AC-5: init sem IDE no projeto não escreve MCP global; com marcador configura só ela', async () => {
  const { spawnSync } = await import('node:child_process');
  const { rootDir } = await import('../_helpers.mjs');
  const { home, files } = fixtureHome();
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-mcp-init-'));
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/app.mjs'), 'export const x = 1;\n');
    const dropIdeEnv = new Set(['OPENCODE', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CLAUDECODE', 'CLAUDE_CODE', 'CURSOR_AGENT']);
    const env = Object.fromEntries(
      Object.entries({ ...process.env, AEGIS_ROOT: repo, AEGIS_MCP_HOME: home }).filter(([key]) => !dropIdeEnv.has(key)),
    );
    const cli = resolve(rootDir, 'lib/aegis_cli.mjs');
    // Home tem as 3 configs, mas o projeto não tem IDE: nada global é escrito.
    const dry = spawnSync(process.execPath, [cli, 'init', '--dry-run'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /MCP: pulado — nenhuma IDE detectada neste projeto/);
    const run = spawnSync(process.execPath, [cli, 'init', '--yes', '--json', '--no-audit'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout.trim().split('\n').at(-1));
    assert.equal(payload.mcp.skipped, true);
    assert.equal(payload.mcp.skipReason, 'no_ide_detected');
    assert.doesNotMatch(readFileSync(files.codex, 'utf8'), /mcp_servers\.aegis/);
    assert.equal(JSON.parse(readFileSync(files.opencode, 'utf8')).mcp.aegis, undefined);
    // Marcador da IDE no projeto: configura só ela, não as outras globais.
    mkdirSync(join(repo, '.opencode'), { recursive: true });
    const withIde = spawnSync(process.execPath, [cli, 'init', '--yes', '--json', '--no-audit'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(withIde.status, 0, withIde.stderr);
    const payload2 = JSON.parse(withIde.stdout.trim().split('\n').at(-1));
    assert.deepEqual(payload2.mcp.results.map((r) => r.ide), ['opencode']);
    assert.ok(JSON.parse(readFileSync(files.opencode, 'utf8')).mcp.aegis);
    assert.doesNotMatch(readFileSync(files.codex, 'utf8'), /mcp_servers\.aegis/);
    // Idempotente: init de novo não duplica nem quebra.
    const again = spawnSync(process.execPath, [cli, 'init', '--yes', '--json', '--no-audit'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(again.status, 0, again.stderr);
    assert.ok(JSON.parse(again.stdout.trim().split('\n').at(-1)).mcp.results.every((r) => r.action === 'unchanged'));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('MCP-INSTALL AC-6: B2 init --ide none/non-MCP pula MCP e --ide codex é válido só-MCP', async () => {
  const { spawnSync } = await import('node:child_process');
  const { rootDir } = await import('../_helpers.mjs');
  const { home, files } = fixtureHome();
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-mcp-init-ide-'));
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/app.mjs'), 'export const x = 1;\n');
    const env = { ...process.env, AEGIS_ROOT: repo, AEGIS_MCP_HOME: home };
    const cli = resolve(rootDir, 'lib/aegis_cli.mjs');
    const dryJson = (ide) => {
      const run = spawnSync(process.execPath, [cli, 'init', '--dry-run', '--json', '--ide', ide], { cwd: repo, env, encoding: 'utf8' });
      assert.equal(run.status, 0, `${ide}: ${run.stderr}`);
      return JSON.parse(run.stdout.trim().split('\n').at(-1));
    };

    for (const ide of ['none', 'claude', 'cursor']) {
      const payload = dryJson(ide);
      assert.equal(payload.ide.name, ide);
      assert.equal(payload.mcp.skipped, true, ide);
      assert.equal(payload.mcp.skipReason, `ide_${ide}`);
      assert.deepEqual(payload.mcp.plan, []);
    }
    const codex = dryJson('codex');
    assert.equal(codex.ide.name, 'codex');
    assert.equal(codex.ide.adapter, null);
    assert.equal(codex.mcp.skipped, false);
    assert.deepEqual(codex.mcp.plan.map((step) => step.ide), ['codex']);
    assert.deepEqual(dryJson('opencode').mcp.plan.map((step) => step.ide), ['opencode']);

    // Nada foi gravado nas configs do home em dry-run.
    assert.doesNotMatch(readFileSync(files.codex, 'utf8'), /mcp_servers\.aegis/);
    assert.equal(JSON.parse(readFileSync(files.opencode, 'utf8')).mcp.aegis, undefined);

    const invalid = spawnSync(process.execPath, [cli, 'init', '--dry-run', '--json', '--ide', 'emacs'], { cwd: repo, env, encoding: 'utf8' });
    assert.notEqual(invalid.status, 0);
    assert.match(`${invalid.stdout}\n${invalid.stderr}`, /invalid_ide:emacs/u);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
