import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { probeHostCapabilities, hostProfileLines } from './host_capabilities.mjs';
import { analyzeProjectForInit, writeInitArtifacts } from './project_onboarding.mjs';

function fixture() {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-host-'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src/app.ts'), 'export const x: number = 1;\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { typescript: '^5' } }));
  return repo;
}

test('sonda: config no projeto prova mcp/hooks; askUser/subagents no máximo documentação', () => {
  const repo = fixture();
  try {
    writeFileSync(join(repo, 'opencode.json'), JSON.stringify({ mcp: {} }));
    const profile = probeHostCapabilities({
      repositoryRoot: repo, ide: { name: 'opencode', candidates: ['opencode'] }, env: { OPENCODE: 'segredo-nao-vaza' },
    });
    assert.equal(profile.capabilities.mcpConfig.confidence, 'proven');
    assert.equal(profile.capabilities.hooks.confidence, 'documentation');
    assert.equal(profile.capabilities.askUser.confidence, 'documentation');
    assert.equal(profile.capabilities.subagents.confidence, 'documentation');
    assert.ok(profile.capabilities.askUser.safePath);
    assert.doesNotMatch(JSON.stringify(profile), /segredo-nao-vaza/u);
    assert.match(hostProfileLines(profile)[0] ?? '', /fora do commit/u);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('sonda: host ambíguo/desconhecido não presume capacidade e usa caminho seguro', () => {
  const repo = fixture();
  try {
    const ambiguous = probeHostCapabilities({
      repositoryRoot: repo, ide: { name: null, ambiguous: true, candidates: ['opencode', 'codex'] }, env: {},
    });
    assert.equal(ambiguous.host, null);
    for (const cap of Object.values(ambiguous.capabilities)) {
      assert.equal(cap.confidence, 'unverified');
      assert.equal(cap.value, null);
      assert.ok(cap.safePath);
    }
    const unknown = probeHostCapabilities({
      repositoryRoot: repo, ide: { name: 'casa-nova', candidates: ['casa-nova'] }, env: {},
    });
    assert.equal(/** @type {any} */ (unknown).knownProfile, false);
    assert.equal(unknown.capabilities.askUser.confidence, 'unverified');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('init grava perfil só no local ignorado, nunca na config do projeto', async () => {
  const repo = fixture();
  try {
    writeFileSync(join(repo, 'opencode.json'), JSON.stringify({ mcp: {} }));
    const plan = analyzeProjectForInit(repo, { env: {} });
    assert.equal(plan.hostProfile.host, 'opencode');
    await writeInitArtifacts(repo, plan, {});
    const local = JSON.parse(readFileSync(join(repo, '.harness/local.json'), 'utf8'));
    assert.equal(local.hostProfile.host, 'opencode');
    assert.equal(local.hostProfile.capabilities.mcpConfig.confidence, 'proven');
    const project = readFileSync(join(repo, '.harness/config/project.json'), 'utf8');
    assert.doesNotMatch(project, /hostProfile|opencode/u);
    const gitignore = readFileSync(join(repo, '.gitignore'), 'utf8');
    assert.match(gitignore, /\.harness\/local\.json/u);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('diabo: config de uma capacidade não prova a outra; proven-false mantém caminho seguro', () => {
  const repo = fixture();
  try {
    mkdirSync(join(repo, '.cursor'), { recursive: true });
    writeFileSync(join(repo, '.cursor/mcp.json'), JSON.stringify({ mcpServers: {} }));
    const cursor = probeHostCapabilities({ repositoryRoot: repo, ide: { name: 'cursor', candidates: ['cursor'] }, env: {} });
    assert.equal(cursor.capabilities.mcpConfig.confidence, 'proven');
    assert.notEqual(cursor.capabilities.hooks.confidence, 'proven');
    mkdirSync(join(repo, '.codex'), { recursive: true });
    writeFileSync(join(repo, '.codex/config.toml'), '[mcp_servers.x]\n');
    const codex = probeHostCapabilities({ repositoryRoot: repo, ide: { name: 'codex', candidates: ['codex'] }, env: {} });
    assert.equal(codex.capabilities.mcpConfig.confidence, 'proven');
    assert.equal(codex.capabilities.hooks.value, false);
    assert.ok(codex.capabilities.hooks.safePath);
    const explicit = probeHostCapabilities({
      repositoryRoot: repo, ide: { name: 'opencode', candidates: ['opencode'], evidence: ['--ide opencode'] }, env: {},
    });
    assert.equal(explicit.capabilities.askUser.confidence, 'documentation');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('Muse detectado por ambiente, perfil local com capacidades e selo nunca forjado', async () => {
  const repo = fixture();
  try {
    const plan = analyzeProjectForInit(repo, { env: { HATCH_API_SOCKET: '/tmp/segredo' } });
    assert.equal(plan.ide.name, 'muse');
    assert.equal(plan.hostProfile.capabilities.subagents.value, true);
    assert.equal(plan.hostProfile.capabilities.ownComputer.value, true);
    assert.equal(plan.hostProfile.capabilities.browser.value, true);
    assert.equal(plan.hostProfile.capabilities.ownerChannel.value, true);
    assert.match(/** @type {any} */ (plan.hostProfile).hostNote, /selo humano.*nunca forjado/u);
    assert.doesNotMatch(JSON.stringify(plan.hostProfile), /\/tmp\/segredo/u);
    await writeInitArtifacts(repo, plan, {});
    assert.doesNotMatch(readFileSync(join(repo, '.harness/config/project.json'), 'utf8'), /muse|hostProfile/u);
    assert.match(readFileSync(join(repo, '.gitignore'), 'utf8'), /\.harness\/local\.json/u);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('híbrido: sem sinal lista completa, outro manual e múltiplas casas', () => {
  const repo = fixture();
  try {
    const none = analyzeProjectForInit(repo, { env: {} });
    assert.match(none.ide.question?.question ?? '', /muse.*outro:<nome>.*none/u);
    const manual = analyzeProjectForInit(repo, { env: {}, explicitIde: 'other:minha-casa' });
    assert.equal(manual.ide.name, 'minha-casa');
    assert.equal(/** @type {any} */ (manual.hostProfile).knownProfile, false);
    const multi = analyzeProjectForInit(repo, { env: {}, explicitIde: 'muse,opencode' });
    assert.deepEqual(/** @type {any} */ (multi.ide).hosts, ['muse', 'opencode']);
    assert.equal(/** @type {any} */ (multi.hostProfile).profiles.length, 2);
    assert.throws(() => analyzeProjectForInit(repo, { env: {}, explicitIde: 'other:../evil' }), /invalid_ide/u);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
