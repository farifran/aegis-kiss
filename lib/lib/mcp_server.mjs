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
    description: 'Estado atual do Aegis: envelope com estado, ator, única ação legal, schema/template e erros com campo. Chame só no início ou após ação humana/externa; a resposta de aegis_act já é o próximo envelope — sem polling de observe entre ações.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'aegis_act',
    description: 'Executa somente a ação legal projetada. Passe action e revision exatamente como recebidos e o payload conforme o inputSchema da ação (schemaOmitted=true: schema já entregue nesta sessão). Encadeie passos já decididos em then:[{action,payload}] (ex.: start+submit_decision, close+attest_diff_review+close) numa chamada só; a cadeia para em erro ou ator humano. A resposta já é o próximo envelope; não chame aegis_observe entre ações. actor=done significa terminal: pare.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'revision'],
      properties: {
        action: { type: 'string' },
        revision: { type: 'string' },
        payload: { type: 'object' },
        then: {
          type: 'array', maxItems: 3,
          items: {
            type: 'object', additionalProperties: false, required: ['action'],
            properties: { action: { type: 'string' }, payload: { type: 'object' } },
          },
        },
      },
    },
  },
]);

// Delta por sessão: schema/template de cada ação são entregues uma vez;
// projeções repetidas da mesma ação omitem a parte fixa (schemaOmitted) e
// carregam só estado/contexto/erros/revision. Repetir schema a cada volta
// inflava o contexto e quebrava o cache de prompt (custo medido ao vivo).
const deliveredSchemasByRoot = new Map();

function applySchemaDelta(envelope, root) {
  const action = envelope?.action;
  if (!action?.id || !('inputSchema' in action)) return envelope;
  let delivered = deliveredSchemasByRoot.get(root);
  if (!delivered) {
    delivered = new Set();
    deliveredSchemasByRoot.set(root, delivered);
  }
  // Chave inclui o risco: attest em risco alto tem schema mais estrito que
  // em risco normal e precisa ser entregue mesmo se o normal já foi.
  const key = `${action.id}:${action.context?.risk ?? ''}`;
  if (!delivered.has(key)) {
    delivered.add(key);
    return envelope;
  }
  const { inputSchema: _inputSchema, template: _template, ...rest } = action;
  return { ...envelope, action: { ...rest, schemaOmitted: true } };
}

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
  const delta = applySchemaDelta(envelope, root);
  return {
    isError: Array.isArray(delta.errors) && delta.errors.length > 0,
    structuredContent: delta,
    // Resposta mínima: content não duplica o envelope (structuredContent já
    // o carrega); duplicar dobrava os tokens do envelope em hosts que
    // injetam os dois no contexto.
    content: [{ type: 'text', text: `${delta.state} actor=${delta.actor} action=${delta.action?.id ?? 'done'}` }],
  };
}

function callTool(params, root) {
  const args = params?.arguments ?? {};
  if (params?.name === 'aegis_observe') return runCli('observe', null, root);
  if (params?.name === 'aegis_act') {
    return runCli('act', { action: args.action, revision: args.revision, payload: args.payload ?? {}, ...(Array.isArray(args.then) ? { then: args.then } : {}) }, root);
  }
  return null;
}

/** @param {any} message @param {string} root */
export function handleMcpMessage(message, root) {
  const { id, method, params } = message ?? {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  if (method === 'initialize') {
    deliveredSchemasByRoot.delete(root); // sessão nova: schemas são reentregues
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
