// Adaptadores de execução (OpenCode CLI + mock offline) com parsing de eventos NDJSON,
// reconciliação opcional com SQLite do OpenCode e hard-stops de tempo de parede e USD.

import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, relative, resolve, resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { GATE_EVENT_PREFIX } from '../../lib/lib/gate_event.mjs';
import { roundUsd } from './ledger.mjs';

export function emptyTokenUsage() {
  return {
    input_fresh: 0,
    input_cached: 0,
    input_cache_write: 0,
    output: 0,
    reasoning: 0,
  };
}

function addTokens(target, delta) {
  target.input_fresh += Math.max(0, Math.trunc(Number(delta.input_fresh) || 0));
  target.input_cached += Math.max(0, Math.trunc(Number(delta.input_cached) || 0));
  target.input_cache_write += Math.max(0, Math.trunc(Number(delta.input_cache_write) || 0));
  target.output += Math.max(0, Math.trunc(Number(delta.output) || 0));
  target.reasoning += Math.max(0, Math.trunc(Number(delta.reasoning) || 0));
}

function extractBalancedJsonObjects(text) {
  const objects = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            objects.push(JSON.parse(text.slice(start, i + 1)));
            start = i;
          } catch {
            // Candidato não é JSON; continua procurando.
          }
          break;
        }
      }
    }
  }
  return objects;
}

function summarizeStructuredEnvelope(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const legalAction = typeof obj.action?.id === 'string' ? obj.action.id : null;
  if (typeof obj.state !== 'string' && !legalAction && typeof obj.actor !== 'string') return null;
  return {
    state: typeof obj.state === 'string' ? obj.state : null,
    actor: typeof obj.actor === 'string' ? obj.actor : null,
    legal_action: legalAction,
    result_code: typeof obj.result?.code === 'string' ? obj.result.code : null,
    error_codes: Array.isArray(obj.errors)
      ? obj.errors.map((err) => err?.code).filter((code) => typeof code === 'string')
      : [],
  };
}

/**
 * Extrai códigos de erro estruturados do Aegis. Menções em prosa não contam:
 * só eventos `[AEGIS][EVENT]`, objetos JSON com `ok:false`, `errors[]` ou
 * `error.code`. Também resume o último envelope estruturado para o turn_log.
 */
export function extractAegisErrorCodes(text) {
  const byCode = {};
  const events = [];
  let envelope = null;
  if (typeof text !== 'string' || text.length === 0) {
    return { inputFieldInvalid: 0, byCode, events, envelope };
  }
  const bump = (code, source) => {
    if (typeof code !== 'string' || code.length === 0) return;
    byCode[code] = (byCode[code] ?? 0) + 1;
    events.push({ code, source });
  };

  for (const line of text.split(/\r?\n/u)) {
    const prefixIdx = line.indexOf(GATE_EVENT_PREFIX);
    if (prefixIdx === -1) continue;
    try {
      const parsed = JSON.parse(line.slice(prefixIdx + GATE_EVENT_PREFIX.length));
      if (parsed?.ok === false && typeof parsed?.code === 'string') bump(parsed.code, 'gate_event');
      if (Array.isArray(parsed?.codes)) {
        for (const extra of parsed.codes) {
          if (extra !== parsed.code) bump(extra, 'gate_event');
        }
      }
    } catch {
      // Ignora evento malformado; não vira contagem por menção.
    }
  }

  for (const obj of extractBalancedJsonObjects(text)) {
    const summary = summarizeStructuredEnvelope(obj);
    if (summary) envelope = summary;
    if (obj?.schema === 'aegis.gate_event.v1') continue;
    if (obj?.ok === false && typeof obj?.code === 'string') bump(obj.code, 'json');
    if (Array.isArray(obj?.errors)) {
      for (const err of obj.errors) {
        if (typeof err?.code === 'string') bump(err.code, 'json_errors');
      }
    }
    if (obj?.error && typeof obj.error.code === 'string') bump(obj.error.code, 'json_error');
  }

  return {
    inputFieldInvalid: byCode.INPUT_FIELD_INVALID ?? 0,
    byCode,
    events,
    envelope,
  };
}

function mergeErrorCounts(target, source) {
  for (const [code, count] of Object.entries(source)) {
    target[code] = (target[code] ?? 0) + count;
  }
}

function extractToolTextFromPart(part) {
  const chunks = [];
  const state = part?.state;
  if (typeof state?.output === 'string') chunks.push(state.output);
  if (typeof state?.error === 'string') chunks.push(state.error);
  if (Array.isArray(state?.content)) {
    for (const item of state.content) {
      if (typeof item?.text === 'string') chunks.push(item.text);
    }
  }
  if (typeof part?.output === 'string') chunks.push(part.output);
  return chunks.join('\n');
}

/**
 * Faz parsing tolerante de uma linha NDJSON emitida por `opencode run --format json`.
 */
export function parseOpencodeJsonLine(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const type = typeof event.type === 'string' ? event.type : null;
  const sessionId = typeof event.sessionID === 'string'
    ? event.sessionID
    : (typeof event.sessionId === 'string'
      ? event.sessionId
      : (typeof event.part?.sessionID === 'string' ? event.part.sessionID : null));
  const part = event.part && typeof event.part === 'object' ? event.part : event;
  const tokensObj = part?.tokens ?? event?.tokens ?? null;
  const tokens = emptyTokenUsage();
  let hasTokens = false;
  if (tokensObj && typeof tokensObj === 'object') {
    const cache = tokensObj.cache && typeof tokensObj.cache === 'object' ? tokensObj.cache : {};
    addTokens(tokens, {
      input_fresh: tokensObj.input ?? tokensObj.input_fresh ?? 0,
      input_cached: cache.read ?? tokensObj.cacheRead ?? tokensObj.input_cached ?? 0,
      input_cache_write: cache.write ?? tokensObj.cacheWrite ?? tokensObj.input_cache_write ?? 0,
      output: tokensObj.output ?? 0,
      reasoning: tokensObj.reasoning ?? 0,
    });
    hasTokens = true;
  }
  const rawCost = part?.cost ?? event?.cost ?? null;
  const costUsd = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
  const isStepFinish = type === 'step_finish' || type === 'step-finish' || type === 'message_finish';
  const isToolUse = type === 'tool_use' || type === 'tool-use' || part?.type === 'tool';
  const isError = type === 'error';
  const toolText = isToolUse ? extractToolTextFromPart(part) : '';
  return {
    type,
    sessionId,
    isStepFinish,
    isToolUse,
    isError,
    hasTokens,
    tokens,
    costUsd,
    toolText,
    errorMessage: isError ? String(event.error?.message ?? event.message ?? 'opencode_error') : null,
  };
}

export function defaultOpencodeDbPath() {
  return resolve(homedir(), '.local/share/opencode/opencode.db');
}

/**
 * Reconciliação somente-leitura com o banco SQLite local do OpenCode quando disponível.
 * Retorna `null` silenciosamente se o banco ou tabela não existir.
 */
export function readOpencodeSqliteMetrics(dbPath, sessionId, fromMs, toMs) {
  if (!dbPath || !sessionId || !existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`
      SELECT data
      FROM session_message
      WHERE session_id = ? AND type = 'assistant' AND time_created >= ? AND time_created <= ?
      ORDER BY seq ASC
    `).all(sessionId, fromMs, toMs);
    const tokens = emptyTokenUsage();
    let costUsd = 0;
    let assistantSteps = 0;
    for (const row of rows) {
      let data = {};
      try { data = row.data ? JSON.parse(row.data) : {}; } catch { data = {}; }
      const t = data.tokens ?? {};
      const cache = t.cache ?? {};
      addTokens(tokens, {
        input_fresh: t.input ?? 0,
        input_cached: cache.read ?? 0,
        input_cache_write: cache.write ?? 0,
        output: t.output ?? 0,
        reasoning: t.reasoning ?? 0,
      });
      if (typeof data.cost === 'number' && Number.isFinite(data.cost) && data.cost >= 0) {
        costUsd += data.cost;
      }
      assistantSteps += 1;
    }
    return {
      tokens,
      usd: roundUsd(costUsd),
      llmTurns: assistantSteps,
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore close error */ }
    }
  }
}

function killProcessGracefully(child) {
  if (!child || child.killed) return;
  try { child.kill('SIGTERM'); } catch { /* already exited */ }
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }, 2000);
  timer.unref();
}

/**
 * Executa uma fase via `opencode run --format json` com monitoramento em streaming
 * de tempo de parede e teto de USD em tempo real (mid-run hard-stop).
 */
export async function runOpencodePhase({
  cwd,
  prompt,
  model = null,
  agent = null,
  sessionId = null,
  remainingWallMs,
  remainingUsd,
  env = process.env,
  opencodeBin = 'opencode',
  opencodeDbPath = defaultOpencodeDbPath(),
  extraArgs = [],
}) {
  if (!Number.isFinite(remainingWallMs) || remainingWallMs <= 0) {
    return {
      exitCode: 124,
      sessionId,
      tokens: emptyTokenUsage(),
      usd: 0,
      usdSource: 'runner_event',
      llmTurns: 0,
      toolCalls: 0,
      inputFieldInvalid: 0,
      gateErrorsByCode: {},
      wallMs: 0,
      abortReason: 'WALL_TIME_CAP',
      stderr: '',
    };
  }
  if (!Number.isFinite(remainingUsd) || remainingUsd <= 0) {
    return {
      exitCode: 125,
      sessionId,
      tokens: emptyTokenUsage(),
      usd: 0,
      usdSource: 'runner_event',
      llmTurns: 0,
      toolCalls: 0,
      inputFieldInvalid: 0,
      gateErrorsByCode: {},
      wallMs: 0,
      abortReason: 'USD_CAP_PREFLIGHT',
      stderr: '',
    };
  }

  const args = ['run', '--format', 'json', '--standalone', '--archived', '--auto'];
  if (model) args.push('--model', model);
  if (agent) args.push('--agent', agent);
  if (sessionId) args.push('--session', sessionId);
  if (Array.isArray(extraArgs) && extraArgs.length > 0) args.push(...extraArgs);
  args.push(prompt);

  const startedAt = Date.now();
  const tokens = emptyTokenUsage();
  const gateErrorsByCode = {};
  let observedSessionId = sessionId;
  let phaseUsd = 0;
  let sawCostEvent = false;
  let llmTurns = 0;
  let toolCalls = 0;
  let inputFieldInvalid = 0;
  let abortReason = null;
  let stderr = '';
  let stdoutBuffer = '';

  const exitCode = await new Promise((resolveExit) => {
    const child = spawn(opencodeBin, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const wallTimer = setTimeout(() => {
      if (!abortReason) abortReason = 'WALL_TIME_CAP';
      killProcessGracefully(child);
    }, Math.max(1, Math.trunc(remainingWallMs)));
    wallTimer.unref();

    const handleLine = (line) => {
      const parsed = parseOpencodeJsonLine(line);
      if (!parsed) return;
      if (parsed.sessionId) observedSessionId = parsed.sessionId;
      if (parsed.isStepFinish) {
        llmTurns += 1;
        if (parsed.hasTokens) addTokens(tokens, parsed.tokens);
        if (parsed.costUsd !== null) {
          sawCostEvent = true;
          phaseUsd = roundUsd(phaseUsd + parsed.costUsd);
          if (phaseUsd >= remainingUsd && !abortReason) {
            abortReason = 'USD_CAP_MIDRUN';
            killProcessGracefully(child);
          }
        }
      }
      if (parsed.isToolUse) {
        toolCalls += 1;
        if (parsed.toolText) {
          const extracted = extractAegisErrorCodes(parsed.toolText);
          inputFieldInvalid += extracted.inputFieldInvalid;
          mergeErrorCounts(gateErrorsByCode, extracted.byCode);
        }
      }
      if (parsed.isError && parsed.errorMessage) {
        stderr += `${parsed.errorMessage}\n`;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/u);
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(wallTimer);
      if (!abortReason) abortReason = 'RUNNER_ERROR';
      stderr += `${err.message}\n`;
      resolveExit(1);
    });

    child.on('close', (code) => {
      clearTimeout(wallTimer);
      if (stdoutBuffer.trim().length > 0) handleLine(stdoutBuffer);
      resolveExit(code ?? 1);
    });
  });

  const finishedAt = Date.now();
  const wallMs = Math.max(0, finishedAt - startedAt);
  let usdSource = sawCostEvent ? 'runner_event' : 'unavailable';

  // Reconcilia com opencode.db somente se o stream não entregou custo/tokens.
  if (!sawCostEvent && observedSessionId) {
    const dbMetrics = readOpencodeSqliteMetrics(opencodeDbPath, observedSessionId, startedAt - 2000, finishedAt + 2000);
    if (dbMetrics && dbMetrics.llmTurns > 0) {
      if (llmTurns === 0) llmTurns = dbMetrics.llmTurns;
      if (tokens.input_fresh + tokens.output + tokens.input_cached === 0) {
        addTokens(tokens, dbMetrics.tokens);
      }
      if (dbMetrics.usd > 0) {
        phaseUsd = dbMetrics.usd;
        usdSource = 'sqlite_db';
      }
    }
  }

  return {
    exitCode,
    sessionId: observedSessionId,
    tokens,
    usd: roundUsd(phaseUsd),
    usdSource,
    llmTurns,
    toolCalls,
    inputFieldInvalid,
    gateErrorsByCode,
    wallMs,
    abortReason,
    stderr,
  };
}

/**
 * Runner determinístico offline para testes e dry-runs de validação do driver.
 * Aceita um manipulador `mockHandler(ctx)` que simula passos, edições e streaming de custo.
 */
export async function runMockPhase(ctx) {
  const { mockHandler, remainingWallMs, remainingUsd } = ctx;
  if (!Number.isFinite(remainingWallMs) || remainingWallMs <= 0) {
    return {
      exitCode: 124,
      sessionId: ctx.sessionId ?? 'mock-session',
      tokens: emptyTokenUsage(),
      usd: 0,
      usdSource: 'mock',
      llmTurns: 0,
      toolCalls: 0,
      inputFieldInvalid: 0,
      gateErrorsByCode: {},
      wallMs: 0,
      abortReason: 'WALL_TIME_CAP',
      stderr: '',
    };
  }
  if (!Number.isFinite(remainingUsd) || remainingUsd <= 0) {
    return {
      exitCode: 125,
      sessionId: ctx.sessionId ?? 'mock-session',
      tokens: emptyTokenUsage(),
      usd: 0,
      usdSource: 'mock',
      llmTurns: 0,
      toolCalls: 0,
      inputFieldInvalid: 0,
      gateErrorsByCode: {},
      wallMs: 0,
      abortReason: 'USD_CAP_PREFLIGHT',
      stderr: '',
    };
  }
  if (typeof mockHandler !== 'function') {
    throw new Error('mock_runner_requires_handler');
  }
  const startedAt = Date.now();
  const tokens = emptyTokenUsage();
  const gateErrorsByCode = {};
  let phaseUsd = 0;
  let llmTurns = 0;
  let toolCalls = 0;
  let inputFieldInvalid = 0;
  let abortReason = null;

  const result = await mockHandler({
    ...ctx,
    emitStep(step) {
      llmTurns += 1;
      if (step.tokens) addTokens(tokens, step.tokens);
      if (typeof step.toolCalls === 'number') toolCalls += step.toolCalls;
      if (typeof step.toolOutput === 'string') {
        const extracted = extractAegisErrorCodes(step.toolOutput);
        inputFieldInvalid += extracted.inputFieldInvalid;
        mergeErrorCounts(gateErrorsByCode, extracted.byCode);
      }
      if (typeof step.usd === 'number' && Number.isFinite(step.usd) && step.usd >= 0) {
        phaseUsd = roundUsd(phaseUsd + step.usd);
        if (phaseUsd >= remainingUsd) {
          abortReason = 'USD_CAP_MIDRUN';
          return { aborted: true, abortReason };
        }
      }
      const elapsed = (typeof step.simulatedWallMs === 'number' ? step.simulatedWallMs : (Date.now() - startedAt));
      if (elapsed >= remainingWallMs) {
        abortReason = 'WALL_TIME_CAP';
        return { aborted: true, abortReason };
      }
      return { aborted: false, abortReason: null };
    },
  });

  const wallMs = typeof result?.simulatedWallMs === 'number'
    ? Math.max(0, Math.trunc(result.simulatedWallMs))
    : Math.max(0, Date.now() - startedAt);
  if (!abortReason && wallMs >= remainingWallMs) abortReason = 'WALL_TIME_CAP';
  if (!abortReason && result?.abortReason) abortReason = result.abortReason;

  return {
    exitCode: abortReason ? 124 : (result?.exitCode ?? 0),
    sessionId: result?.sessionId ?? ctx.sessionId ?? 'mock-session',
    tokens,
    usd: roundUsd(phaseUsd),
    usdSource: 'mock',
    llmTurns,
    toolCalls,
    inputFieldInvalid,
    gateErrorsByCode,
    wallMs,
    abortReason,
    stderr: result?.stderr ?? '',
  };
}

// --- Zen runner: agent loop via OpenCode Zen chat-completions bridge ---

const zenSessions = new Map();
const ZEN_TOOLS = [
  { type: 'function', function: { name: 'bash', description: 'Run a bash command in the workspace. Returns stdout+stderr and exit code.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
  { type: 'function', function: { name: 'read_file', description: 'Read a UTF-8 file inside workspace by relative path.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Write full UTF-8 content to a file inside workspace by relative path.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'list_files', description: 'List files recursively (relative paths, max 200).', parameters: { type: 'object', properties: {} } } },
];

function zenSafePath(cwd, rel) {
  const target = resolvePath(cwd, String(rel));
  const r = relative(cwd, target);
  if (r.startsWith('..') || r === '') throw new Error('path_outside_workspace');
  return target;
}

function zenExecTool(cwd, name, args, env) {
  try {
    if (name === 'bash') {
      const cmd = String(args.command ?? '');
      if (/aegis-h123|benchmarks\/flow|holdout/iu.test(cmd)) return 'ERROR: forbidden path reference';
      const res = spawnSync('bash', ['-lc', cmd], { cwd, env, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
      const out = `${res.stdout ?? ''}${res.stderr ? `\n[stderr]\n${res.stderr}` : ''}`;
      return `exit=${res.status ?? 1}\n${out.slice(0, 30000)}`;
    }
    if (name === 'read_file') return readFileSync(zenSafePath(cwd, args.path), 'utf8').slice(0, 30000);
    if (name === 'write_file') {
      const t = zenSafePath(cwd, args.path);
      mkdirSync(dirname(t), { recursive: true });
      writeFileSync(t, String(args.content ?? ''), 'utf8');
      return `wrote ${args.path} (${String(args.content ?? '').length} chars)`;
    }
    if (name === 'list_files') {
      const out = [];
      const walk = (d, rel) => { for (const e of readdirSync(d)) { if (e === '.git' || e === 'node_modules') continue; const p = resolvePath(d, e); const r = rel ? `${rel}/${e}` : e; if (statSync(p).isDirectory()) walk(p, r); else out.push(r); if (out.length >= 200) return; } };
      walk(cwd, '');
      return out.join('\n');
    }
    return `ERROR: unknown tool ${name}`;
  } catch (err) { return `ERROR: ${err.message}`; }
}

// --- Cliente MCP nativo (instrumento): fala JSON-RPC stdio com o produto
// bin/aegis_mcp.mjs. O processo persiste por sessão Zen para o schema-delta
// do servidor (schemas entregues uma vez) valer entre pré-selo e pós-selo,
// como num host real com MCP configurado.
const zenMcpClients = new Map();
const AEGIS_MCP_BIN = resolvePath(import.meta.dirname, '../../bin/aegis_mcp.mjs');

export function createZenMcpClient({ cwd, env = process.env }) {
  const child = spawn(process.execPath, [AEGIS_MCP_BIN], {
    cwd,
    env: { ...env, AEGIS_ROOT: cwd },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  let buffer = '';
  let stderr = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/u);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(`mcp_error:${msg.error.code}:${msg.error.message}`));
      else waiter.resolve(msg.result);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', (err) => {
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(err); }
    pending.clear();
  });
  const request = (method, params, timeoutMs = 180000) => new Promise((resolveReq, rejectReq) => {
    const id = nextId;
    nextId += 1;
    const timer = setTimeout(() => {
      pending.delete(id);
      rejectReq(new Error(`mcp_timeout:${method}`));
    }, Math.max(1000, timeoutMs));
    pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  let tools = null;
  return {
    async init(timeoutMs = 60000) {
      if (tools) return tools;
      await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'aegis-flow-zen', version: '0.1.0' } }, timeoutMs);
      notify('notifications/initialized', {});
      const listed = await request('tools/list', {}, timeoutMs);
      tools = (listed?.tools ?? []).map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      }));
      return tools;
    },
    async callTool(name, args, timeoutMs = 180000) {
      const result = await request('tools/call', { name, arguments: args ?? {} }, timeoutMs);
      // Host injeta o envelope (structuredContent) no contexto; o content
      // mínimo do servidor não duplica. Alimentar só o structuredContent
      // reproduz esse host sem dobrar tokens.
      if (result?.structuredContent) return JSON.stringify(result.structuredContent);
      const texts = Array.isArray(result?.content)
        ? result.content.map((item) => item?.text).filter((text) => typeof text === 'string')
        : [];
      return texts.join('\n') || 'ERROR: mcp_empty_result';
    },
    close() {
      for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error('mcp_client_closed')); }
      pending.clear();
      try { child.stdin.end(); } catch { /* already closed */ }
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
    },
    get stderr() { return stderr; },
  };
}

export function closeZenMcpClients() {
  for (const client of zenMcpClients.values()) client.close();
  zenMcpClients.clear();
}

function zenCall(bridgePath, payload, timeoutMs) {
  return new Promise((resolveCall) => {
    const child = execFile('python3', [bridgePath], { timeout: Math.max(1000, timeoutMs), maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      try { resolveCall(JSON.parse(stdout)); }
      catch { resolveCall({ http_status: 0, body: `bridge_error:${err?.message ?? ''}:${String(stderr).slice(0, 500)}:${String(stdout).slice(0, 500)}` }); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

// E1 (instrumento): com AEGIS_ZEN_STUB=1, envelopes Aegis antigos no histórico
// são substituídos por marcador curto; só o envelope mais recente vai integral.
// Simula host ideal com stub (host_history removido); não é comportamento de produto.
function zenStubMessages(messages) {
  const isEnvelope = (m) => m.role === 'tool' && typeof m.content === 'string'
    && m.content.length > 400
    && (m.content.includes('"action"') || m.content.includes('SEAL_REQUIRED') || m.content.includes('.harness/runtime/brief'));
  let last = -1;
  messages.forEach((m, i) => { if (isEnvelope(m)) last = i; });
  if (last <= 0) return messages;
  return messages.map((m, i) => (i < last && isEnvelope(m)
    ? { ...m, content: '[envelope Aegis anterior omitido pelo host; vale apenas o envelope mais recente]' }
    : m));
}

// Host interrupt: envelope terminal da fase encerra a chamada do modelo
// imediatamente. Pré-selo, SEAL_REQUIRED/human_seal não é sugestão: nenhuma
// ferramenta posterior do mesmo batch executa e não há turno de resumo.
// Pós-selo, READY_TO_COMMIT/actor=done também dispensa turno final.
export function envelopeStopsPhase(phase, envelope) {
  if (!envelope) return false;
  if (phase === 'pre_seal' || phase === 'pre_seal_nudge') {
    return envelope.state === 'SEAL_REQUIRED' || envelope.legal_action === 'human_seal';
  }
  if (phase === 'post_seal') {
    return envelope.state === 'READY_TO_COMMIT' || envelope.actor === 'done';
  }
  return false;
}

export async function runZenPhase(ctx) {
  const { cwd, prompt, model, sessionId, remainingWallMs, remainingUsd, env = process.env } = ctx;
  const bridgePath = ctx.zenBridgePath ?? resolvePath(homedir(), 'workspace/tools/zen_bridge.py');
  const base = { tokens: emptyTokenUsage(), usd: 0, usdSource: 'runner_event', allowanceUsd: 0, listCostUsd: 0, cashCostUsd: 0, billingSource: null, llmTurns: 0, toolCalls: 0, inputFieldInvalid: 0, gateErrorsByCode: {}, wallMs: 0, stderr: '', turnLog: [], assistantText: '' };
  if (!Number.isFinite(remainingWallMs) || remainingWallMs <= 0) return { ...base, exitCode: 124, sessionId, abortReason: 'WALL_TIME_CAP' };
  if (!Number.isFinite(remainingUsd) || remainingUsd <= 0) return { ...base, exitCode: 125, sessionId, abortReason: 'USD_CAP_PREFLIGHT' };
  const startedAt = Date.now();
  const useMcp = Boolean(ctx.useMcp);
  const sid = sessionId && zenSessions.has(sessionId) ? sessionId : `zen-${randomUUID()}`;
  const systemContent = ctx.systemPrompt ?? (useMcp
    ? 'You are a coding agent in an isolated workspace. Use tools to inspect, edit and test. Never read files outside the workspace, never look for holdout/benchmark files, and do not read Aegis internal source code. Aegis governance is ONLY via the aegis_observe and aegis_act MCP tools; never run ./aegis via bash. The aegis_act response is already the next envelope; do not poll aegis_observe between actions. Chain already-decided steps with then:[{action,payload}] in one aegis_act call. actor=done is terminal: stop. Finish with a short summary when done or when you must stop for human seal.'
    : 'You are a coding agent in an isolated workspace. Use tools to inspect, edit and test. Never read files outside the workspace, never look for holdout/benchmark files, and do not read Aegis internal source code; use only the ./aegis CLI surface when instructed. Finish with a short summary when done or when you must stop for human seal.');
  const messages = zenSessions.get(sid) ?? [{ role: 'system', content: systemContent }];
  messages.push({ role: 'user', content: prompt });
  let mcpClient = null;
  let zenTools = ctx.noTools ? [] : ZEN_TOOLS;
  if (useMcp) {
    mcpClient = zenMcpClients.get(sid);
    if (!mcpClient) {
      mcpClient = createZenMcpClient({ cwd, env });
      zenMcpClients.set(sid, mcpClient);
    }
    try {
      const mcpTools = await mcpClient.init(Math.max(1000, remainingWallMs - (Date.now() - startedAt)));
      zenTools = ctx.noTools ? [] : [...ZEN_TOOLS, ...mcpTools];
    } catch (err) {
      zenSessions.set(sid, messages);
      return { ...base, exitCode: 1, sessionId: sid, wallMs: Math.max(0, Date.now() - startedAt), abortReason: 'RUNNER_ERROR', stderr: `mcp_init_failed:${err.message}\n` };
    }
  }
  let abortReason = null; let stderr = ''; let hostInterrupted = false; let escalationInjected = false; let phaseBudgetExceeded = false;
  const maxTurns = Number.isFinite(ctx.maxTurns) && ctx.maxTurns > 0 ? Math.trunc(ctx.maxTurns) : 80;
  for (let turn = 0; turn < maxTurns; turn += 1) {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= remainingWallMs) { abortReason = 'WALL_TIME_CAP'; break; }
    const wireMessages = process.env.AEGIS_ZEN_STUB === '1' ? zenStubMessages(messages) : messages;
    const turnStartedAt = Date.now();
    const transcriptBytes = wireMessages.reduce((sum, m) => sum + (typeof m.content === 'string' ? Buffer.byteLength(m.content, 'utf8') : JSON.stringify(m.content ?? '').length), 0);
    const resp = await zenCall(bridgePath, { model, messages: wireMessages, tools: zenTools, max_tokens: ctx.maxTokens ?? 8192, session_id: sid }, remainingWallMs - elapsed);
    if (resp.http_status !== 200 || typeof resp.body !== 'object') { abortReason = 'RUNNER_ERROR'; stderr += `zen_http_${resp.http_status}:${JSON.stringify(resp.body).slice(0, 1000)}\n`; break; }
    const usage = resp.body.usage ?? {};
    base.llmTurns += 1;
    const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? usage.opencode?.tokens?.cache_read ?? 0;
    const cacheWrite = (usage.opencode?.tokens?.cache_write_5m ?? 0) + (usage.opencode?.tokens?.cache_write_1h ?? 0);
    addTokens(base.tokens, {
      input_fresh: Math.max(0, (usage.prompt_tokens ?? usage.input_tokens ?? 0) - cached),
      input_cached: cached,
      input_cache_write: cacheWrite,
      output: usage.completion_tokens ?? usage.output_tokens ?? 0,
      reasoning: usage.completion_tokens_details?.reasoning_tokens ?? usage.opencode?.tokens?.reasoning ?? 0,
    });
    // Allowance accounting (OpenCode Go): usage.cost is cash (0 under Go);
    // usage.opencode.allowance is the subscription allowance consumed and
    // list_cost the undiscounted price. Comparable cost = allowance when
    // present, else cash cost (Zen). Never mix the two silently: all three
    // are recorded per turn and per record.
    const cashCost = usage.cost ?? resp.body.cost ?? null;
    const allowance = usage.opencode?.allowance ?? null;
    const listCost = usage.opencode?.list_cost ?? null;
    const billingSource = usage.opencode?.billing_source ?? null;
    if (billingSource) base.billingSource = billingSource;
    if (typeof allowance === 'number' && Number.isFinite(allowance)) base.allowanceUsd = roundUsd(base.allowanceUsd + allowance);
    if (typeof listCost === 'number' && Number.isFinite(listCost)) base.listCostUsd = roundUsd(base.listCostUsd + listCost);
    if (typeof cashCost === 'number' && Number.isFinite(cashCost)) base.cashCostUsd = roundUsd(base.cashCostUsd + cashCost);
    const cost = (typeof allowance === 'number' && Number.isFinite(allowance)) ? allowance : cashCost;
    if (typeof cost === 'number' && Number.isFinite(cost)) base.usd = roundUsd(base.usd + cost);
    else base.usdSource = 'unavailable';
    const transcriptBytesByRole = {};
    for (const m of wireMessages) {
      const bytes = typeof m.content === 'string'
        ? Buffer.byteLength(m.content, 'utf8')
        : JSON.stringify(m.content ?? '').length;
      transcriptBytesByRole[m.role ?? 'unknown'] = (transcriptBytesByRole[m.role ?? 'unknown'] ?? 0) + bytes;
    }
    const turnEntry = {
      phase: ctx.phase ?? null,
      turn: base.llmTurns,
      transcript_messages: wireMessages.length,
      transcript_bytes: transcriptBytes,
      transcript_bytes_by_role: transcriptBytesByRole,
      stub_applied: process.env.AEGIS_ZEN_STUB === '1',
      input_fresh: Math.max(0, (usage.prompt_tokens ?? usage.input_tokens ?? 0) - cached),
      input_cached: cached,
      output: usage.completion_tokens ?? usage.output_tokens ?? 0,
      reasoning: usage.completion_tokens_details?.reasoning_tokens ?? 0,
      usd: typeof cost === 'number' && Number.isFinite(cost) ? roundUsd(cost) : null,
      allowance_usd: typeof allowance === 'number' && Number.isFinite(allowance) ? roundUsd(allowance) : null,
      list_cost_usd: typeof listCost === 'number' && Number.isFinite(listCost) ? roundUsd(listCost) : null,
      cash_cost_usd: typeof cashCost === 'number' && Number.isFinite(cashCost) ? roundUsd(cashCost) : null,
      billing_source: billingSource,
      model,
      tool_calls: 0,
      assistant_content_bytes: 0,
      finish_reason: resp.body.choices?.[0]?.finish_reason ?? null,
      actions: [],
      gate_errors_by_code: {},
      wall_ms: Math.max(0, Date.now() - turnStartedAt),
    };
    base.turnLog.push(turnEntry);
    const msg = resp.body.choices?.[0]?.message;
    if (!msg) { abortReason = 'RUNNER_ERROR'; stderr += 'zen_no_message\n'; break; }
    base.assistantText += typeof msg.content === 'string' ? msg.content : '';
    turnEntry.assistant_content_bytes = typeof msg.content === 'string'
      ? Buffer.byteLength(msg.content, 'utf8')
      : 0;
    messages.push(msg);
    if (base.usd >= remainingUsd) { abortReason = 'USD_CAP_MIDRUN'; break; }
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (calls.length === 0) break;
    turnEntry.tool_calls = calls.length;
    let stopPhase = false;
    for (const call of calls) {
      base.toolCalls += 1;
      let args = {};
      try { args = JSON.parse(call.function?.arguments ?? '{}'); } catch { args = {}; }
      let output;
      if (stopPhase) {
        output = 'HOST_INTERRUPTED: envelope terminal da fase; ferramenta não executada.';
      } else if (useMcp && (call.function?.name === 'aegis_observe' || call.function?.name === 'aegis_act')) {
        try {
          output = await mcpClient.callTool(
            call.function.name,
            args,
            Math.max(1000, remainingWallMs - (Date.now() - startedAt)),
          );
        } catch (err) {
          output = `ERROR: mcp_call_failed:${err.message}`;
        }
      } else if (useMcp && call.function?.name === 'bash' && /(?:^|[;&|]\s*)\.\/aegis\b/u.test(String(args.command ?? ''))) {
        output = 'ERROR: Aegis governance is via aegis_observe/aegis_act MCP tools in this host; do not run ./aegis via bash.';
      } else {
        output = zenExecTool(cwd, call.function?.name, args, env);
      }
      const extracted = extractAegisErrorCodes(output);
      if (!stopPhase && envelopeStopsPhase(ctx.phase, extracted.envelope)) {
        stopPhase = true;
        hostInterrupted = true;
        turnEntry.host_interrupted = true;
      }
      base.inputFieldInvalid += extracted.inputFieldInvalid;
      mergeErrorCounts(base.gateErrorsByCode, extracted.byCode);
      mergeErrorCounts(turnEntry.gate_errors_by_code, extracted.byCode);
      const command = typeof args.command === 'string' ? args.command : '';
      const aegisCommand = command.match(/(?:^|[;&|]\s*)\.\/aegis\s+([a-z][a-z_-]*)/u)?.[1] ?? null;
      const requestedAction = (typeof args.action === 'string' ? args.action : null)
        ?? command.match(/"action"\s*:\s*"([a-z][a-z0-9_]*)"/u)?.[1] ?? null;
      const exitMatch = output.match(/^exit=(-?\d+)\n/u);
      turnEntry.actions.push({
        tool: call.function?.name ?? null,
        aegis_command: aegisCommand,
        requested_action: requestedAction,
        path: typeof args.path === 'string' ? args.path : null,
        exit_code: exitMatch ? Number(exitMatch[1]) : null,
        output_bytes: Buffer.byteLength(output, 'utf8'),
        gate_errors_by_code: extracted.byCode,
        gate_error_events: extracted.events,
        envelope: extracted.envelope,
      });
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
    turnEntry.wall_ms = Math.max(0, Date.now() - turnStartedAt);
    if (stopPhase) break;
    if (!escalationInjected && Number.isFinite(ctx.escalateAfterTurns)
      && base.llmTurns >= ctx.escalateAfterTurns && ctx.escalationPrompt) {
      escalationInjected = true;
      turnEntry.escalation_injected = true;
      messages.push({ role: 'user', content: ctx.escalationPrompt });
    }
  }
  if (!abortReason && !hostInterrupted && base.llmTurns >= maxTurns && maxTurns < 80) phaseBudgetExceeded = true;
  zenSessions.set(sid, messages);
  return { ...base, exitCode: abortReason ? 1 : 0, sessionId: sid, wallMs: Math.max(0, Date.now() - startedAt), abortReason, stderr, hostInterrupted, escalationInjected, phaseBudgetExceeded };
}
