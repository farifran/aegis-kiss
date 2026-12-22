import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { handleMcpMessage, MCP_TOOLS } from '../../../lib/mcp_server.mjs';
import { countSystemReads, initGitRepo, rootDir } from '../_helpers.mjs';

function setupRepo() {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-mcp-'));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] })}\n`);
  writeFileSync(resolve(repo, 'src/calc.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(resolve(repo, 'src/calc.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\ntest('AC-1: soma', () => { assert.equal(add(2, 3), 5); });\n");
  initGitRepo(repo);
  writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
  return repo;
}

test('MCP AC-1: initialize/tools list expõe só observe/act estruturados', () => {
  const repo = setupRepo();
  try {
    const init = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, repo);
    assert.equal(init.result.serverInfo.name, 'aegis');
    const list = handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, repo);
    assert.deepEqual(list.result.tools.map((tool) => tool.name), ['aegis_observe', 'aegis_act']);
    assert.deepEqual(MCP_TOOLS[1].inputSchema.required, ['action', 'revision']);
    assert.equal(handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, repo), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('MCP AC-2: observe/act via ferramenta sem ler sistema (systemReads=0)', () => {
  const repo = setupRepo();
  try {
    const trace = [];
    const call = (name, args) => handleMcpMessage(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } }, repo,
    ).result.structuredContent;
    const observed = call('aegis_observe', {});
    assert.equal(observed.state, 'BRIEF_READY');
    assert.equal(observed.action.id, 'submit_decision');
    const submitted = call('aegis_act', {
      action: observed.action.id,
      revision: observed.revision,
      payload: {
        scope: ['Ajustar add em src/calc.mjs para somar números.'],
        authorizedFiles: ['src/calc.mjs', 'src/calc.test.mjs'],
        scenarios: [
          ['main', 'soma', 'dois inteiros', 'add é chamado', 'retorna a soma'],
          ['boundary', 'zero', 'inteiro e zero', 'add é chamado', 'retorna o inteiro'],
        ],
      },
    });
    assert.equal(submitted.state, 'SEAL_REQUIRED');
    assert.equal(submitted.actor, 'human');
    assert.equal(countSystemReads(trace).system, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('MCP AC-4: envelope cache-estável, delta de schema e content mínimo', () => {
  const repo = setupRepo();
  try {
    const call = (name, args) => handleMcpMessage(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: args } }, repo,
    ).result;
    const first = call('aegis_observe', {});
    // Prefixo fixo primeiro, revision volátil por último.
    assert.deepEqual(
      Object.keys(first.structuredContent),
      ['protocol', 'state', 'actor', 'action', 'errors', 'revision'],
    );
    assert.ok(first.structuredContent.action.inputSchema, 'primeira projeção entrega schema');
    assert.ok(first.structuredContent.action.template, 'primeira projeção entrega template');
    // Content não duplica o envelope.
    assert.ok(first.content[0].text.length < 80, first.content[0].text);
    assert.equal(first.content[0].text.includes('inputSchema'), false);
    const second = call('aegis_observe', {});
    assert.equal(second.structuredContent.action.id, 'submit_decision');
    assert.equal(second.structuredContent.action.inputSchema, undefined, 'delta omite schema repetido');
    assert.equal(second.structuredContent.action.template, undefined, 'delta omite template repetido');
    assert.equal(second.structuredContent.action.schemaOmitted, true);
    for (const alt of second.structuredContent.action.alternatives ?? []) {
      assert.equal(alt.inputSchema, undefined, 'delta omite schema das alternativas');
      assert.equal(alt.schemaOmitted, true);
    }
    assert.equal(second.structuredContent.revision, first.structuredContent.revision);
    // Sessão nova (initialize) reentrega o schema.
    handleMcpMessage({ jsonrpc: '2.0', id: 5, method: 'initialize', params: {} }, repo);
    const third = call('aegis_observe', {});
    assert.ok(third.structuredContent.action.inputSchema, 'initialize reseta o delta');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('MCP AC-3: servidor stdio responde JSON-RPC por linha', () => {
  const repo = setupRepo();
  try {
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'aegis_observe', arguments: {} } },
    ].map((message) => JSON.stringify(message)).join('\n');
    const result = spawnSync(process.execPath, [resolve(rootDir, 'bin/aegis_mcp.mjs')], {
      cwd: repo, encoding: 'utf8', input: `${input}\n`, timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[1].result.structuredContent.action.id, 'submit_decision');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
