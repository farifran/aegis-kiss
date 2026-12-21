import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';

// Adaptador MCP fino (Fase 5): expõe observe/act como ferramentas estruturadas
// sobre o protocolo caixa-preta existente, sem dependência nova. O modelo não
// monta shell/heredoc nem lê internos; a CLI continua fallback idêntico.
const CLI_PATH = resolve(import.meta.dirname, '../aegis_cli.mjs');

export const MCP_TOOLS = Object.freeze([
  {
    name: 'aegis_observe',
    description: 'Estado atual do Aegis: envelope com estado, ator, única ação legal, schema/template e erros com campo. Chame antes de agir e após cada ação.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'aegis_act',
    description: 'Executa somente a ação legal projetada por aegis_observe. Passe action e revision exatamente como recebidos e o payload conforme o inputSchema da ação. actor=done significa terminal: pare.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'revision'],
      properties: {
        action: { type: 'string' },
        revision: { type: 'string' },
        payload: { type: 'object' },
      },
    },
  },
]);

function runCli(command, input, root) {
  const result = spawnSync(process.execPath, [CLI_PATH, command], {
    cwd: root,
    env: { ...process.env, AEGIS_ROOT: root },
    encoding: 'utf8',
    input: input === null ? undefined : JSON.stringify(input),
    timeout: 180_000,
  });
  let envelope = null;
  try { envelope = JSON.parse(result.stdout); } catch { envelope = null; }
  if (!envelope) {
    return {
      isError: true,
      content: [{ type: 'text', text: `aegis ${command} falhou: ${(result.stderr || result.stdout || '').slice(0, 2000)}` }],
    };
  }
  return {
    isError: Array.isArray(envelope.errors) && envelope.errors.length > 0,
    structuredContent: envelope,
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
  };
}

function callTool(params, root) {
  const args = params?.arguments ?? {};
  if (params?.name === 'aegis_observe') return runCli('observe', null, root);
  if (params?.name === 'aegis_act') {
    return runCli('act', { action: args.action, revision: args.revision, payload: args.payload ?? {} }, root);
  }
  return null;
}

/** @param {any} message @param {string} root */
export function handleMcpMessage(message, root) {
  const { id, method, params } = message ?? {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  if (method === 'initialize') {
    return reply({
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'aegis', version: '0.1.0' },
    });
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: MCP_TOOLS });
  if (method === 'tools/call') {
    const result = callTool(params, root);
    return result ? reply(result) : fail(-32602, `unknown tool: ${params?.name}`);
  }
  if (id === undefined || id === null) return null; // notificação
  return fail(-32601, `method not found: ${method}`);
}

export function runMcpServer(root = resolve(process.env['AEGIS_ROOT'] || process.cwd())) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const response = handleMcpMessage(message, root);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  });
}
