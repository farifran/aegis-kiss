// Adaptadores de execução (OpenCode CLI + mock offline) com parsing de eventos NDJSON,
// reconciliação opcional com SQLite do OpenCode e hard-stops de tempo de parede e USD.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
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

/**
 * Extrai códigos de erro do Aegis (`INPUT_FIELD_INVALID` e eventos `[AEGIS][EVENT]`)
 * de texto de saída de tool calls ou envelopes JSON.
 */
export function extractAegisErrorCodes(text) {
  const byCode = {};
  if (typeof text !== 'string' || text.length === 0) {
    return { inputFieldInvalid: 0, byCode };
  }
  const bump = (code) => {
    if (typeof code !== 'string' || code.length === 0) return;
    byCode[code] = (byCode[code] ?? 0) + 1;
  };
  let foundStructured = false;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const prefixIdx = trimmed.indexOf(GATE_EVENT_PREFIX);
    if (prefixIdx !== -1) {
      try {
        const parsed = JSON.parse(trimmed.slice(prefixIdx + GATE_EVENT_PREFIX.length));
        if (typeof parsed?.code === 'string') {
          bump(parsed.code);
          foundStructured = true;
        }
        if (Array.isArray(parsed?.codes)) {
          for (const extra of parsed.codes) {
            if (extra !== parsed.code) bump(extra);
          }
        }
        continue;
      } catch {
        // Ignora linha malformada
      }
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj?.ok === false && typeof obj?.code === 'string') {
          bump(obj.code);
          foundStructured = true;
        }
        if (Array.isArray(obj?.errors)) {
          for (const err of obj.errors) {
            if (typeof err?.code === 'string') {
              bump(err.code);
              foundStructured = true;
            }
          }
        }
        if (obj?.error && typeof obj.error.code === 'string') {
          bump(obj.error.code);
          foundStructured = true;
        }
      } catch {
        // Não é JSON puro
      }
    }
  }
  if (!foundStructured) {
    const matches = text.match(/\bINPUT_FIELD_INVALID\b/gu);
    if (matches) {
      for (let i = 0; i < matches.length; i += 1) bump('INPUT_FIELD_INVALID');
    }
  }
  return {
    inputFieldInvalid: byCode.INPUT_FIELD_INVALID ?? 0,
    byCode,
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
