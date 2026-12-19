import { Buffer } from 'node:buffer';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { parseGateEvents } from '../../lib/lib/gate_event.mjs';

function parseCliArgs(argv) {
  const args = { plan: null, out: null, session: null, db: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--plan') { args.plan = value; index += 1; continue; }
    if (flag === '--out') { args.out = value; index += 1; continue; }
    if (flag === '--session') { args.session = value; index += 1; continue; }
    if (flag === '--db') { args.db = value; index += 1; continue; }
    throw new Error(`unknown_flag:${flag}`);
  }
  if (!args.plan) throw new Error('missing_plan');
  return args;
}

function readPlan(planPath) {
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  if (plan?.schema !== 'aegis.flow_plan.v1' || !Array.isArray(plan.tasks)) {
    throw new Error('invalid_flow_plan');
  }
  return plan;
}

function defaultDbPath() {
  return resolve(homedir(), '.local/share/opencode/opencode.db');
}

function querySession(db, sessionId) {
  const row = db.prepare('SELECT id, title, directory FROM session_v2 WHERE id = ?').get(sessionId);
  if (!row) throw new Error(`session_not_found:${sessionId}`);
  return { id: row.id, title: row.title, directory: row.directory };
}

function readWindowMessages(db, sessionId, fromMs, toMs) {
  const statement = db.prepare(`
    SELECT id, type, seq, time_created, time_updated, data
    FROM session_message
    WHERE session_id = ? AND time_created >= ? AND time_created <= ?
    ORDER BY seq ASC
  `);
  return statement.all(sessionId, fromMs, toMs);
}

function readToolParts(db, sessionId, fromMs, toMs) {
  const statement = db.prepare(`
    SELECT p.message_id, p.time_created, p.time_updated, p.data
    FROM session_part p
    JOIN session_message m ON m.id = p.message_id AND m.session_id = p.session_id
    WHERE p.session_id = ? AND p.type = 'tool' AND m.time_created >= ? AND m.time_created <= ?
    ORDER BY m.seq ASC, p.ordinal ASC
  `);
  return statement.all(sessionId, fromMs, toMs);
}

function safeJson(raw) {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function emptyTokenTotals() {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function addAssistantMetrics(totals, message) {
  const data = safeJson(message.data);
  const tokens = data.tokens ?? {};
  const cache = tokens.cache ?? {};
  totals.tokens.input += Number(tokens.input) || 0;
  totals.tokens.output += Number(tokens.output) || 0;
  totals.tokens.reasoning += Number(tokens.reasoning) || 0;
  totals.tokens.cacheRead += Number(cache.read) || 0;
  totals.tokens.cacheWrite += Number(cache.write) || 0;
  totals.costUsd += Number(data.cost) || 0;
  const created = Number(data.time?.created);
  const completed = Number(data.time?.completed);
  if (Number.isFinite(created) && Number.isFinite(completed) && completed >= created) {
    totals.modelMs += completed - created;
  }
  totals.assistantSteps += 1;
}

function classifyAegisInvocation(command) {
  if (typeof command !== 'string' || command.length === 0) return null;
  const cli = String.raw`(?:\.\/aegis|bash\s+\.\/aegis|node\s+\S*aegis_cli\.mjs|\S*aegis_cli\.mjs)`;
  const match = command.match(new RegExp(`(?:^|[\\s;&|])${cli}\\s+(brief|apply|next|verify-contract|check|verify-staged|record-review|guard-path|status|clean|init|pre-commit|report|doctor|audit)\\b`, 'u'));
  if (match) return match[1];
  if (new RegExp(`(?:^|[\\s;&|])(?:\\.\\/aegis|bash\\s+\\.\\/aegis)\\s+["']`, 'u').test(command)) return 'brief';
  if (new RegExp(`(?:^|[\\s;&|])${cli}(?:\\s|$)`, 'u').test(command)) return 'other';
  return null;
}

function toolOutputText(state) {
  if (!Array.isArray(state.content)) return '';
  return state.content
    .map((item) => (item && typeof item === 'object' && typeof item.text === 'string' ? item.text : ''))
    .join('\n');
}

function addGateEventsFromState(totals, state) {
  for (const event of parseGateEvents(toolOutputText(state))) {
    totals.gateEvents.total += 1;
    totals.gateEvents.byCommand[event.command] = (totals.gateEvents.byCommand[event.command] ?? 0) + 1;
    totals.gateEvents.byCode[event.code] = (totals.gateEvents.byCode[event.code] ?? 0) + 1;
    totals.gateEvents.byGate[event.gate] = (totals.gateEvents.byGate[event.gate] ?? 0) + 1;
  }
}

function addToolMetrics(totals, part) {
  const data = safeJson(part.data);
  const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : 'unknown';
  totals.toolCalls.total += 1;
  totals.toolCalls.byName[name] = (totals.toolCalls.byName[name] ?? 0) + 1;
  const state = data.state ?? {};
  const metadata = state.metadata ?? {};
  const exitCode = metadata.exit;
  const failed = (typeof exitCode === 'number' && exitCode !== 0) || state.status === 'error';
  if (failed) totals.toolCalls.failed += 1;
  const created = Number(part.time_created);
  const updated = Number(part.time_updated);
  if (Number.isFinite(created) && Number.isFinite(updated) && updated >= created) {
    totals.toolBusyMs += updated - created;
  }
  if (name === 'question') totals.questions += 1;
  addGateEventsFromState(totals, state);
  if (name === 'shell') {
    const subcommand = classifyAegisInvocation(state.input?.command);
    if (subcommand) {
      totals.aegis.invocations += 1;
      totals.aegis.bySubcommand[subcommand] = (totals.aegis.bySubcommand[subcommand] ?? 0) + 1;
      if (failed) totals.aegis.failures += 1;
    }
  }
}

function buildTaskMetrics(db, sessionId, task) {
  const fromMs = Number(task.fromMs);
  const toMs = Number(task.toMs);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) {
    throw new Error(`invalid_task_window:${task.id ?? 'unknown'}`);
  }
  const session = querySession(db, sessionId);
  const messages = readWindowMessages(db, sessionId, fromMs, toMs);
  const messageTypes = {};
  const totals = {
    tokens: emptyTokenTotals(),
    costUsd: 0,
    assistantSteps: 0,
    modelMs: 0,
    toolBusyMs: 0,
    questions: 0,
    toolCalls: { total: 0, failed: 0, byName: {} },
    aegis: { invocations: 0, failures: 0, bySubcommand: {} },
    gateEvents: { total: 0, byCommand: {}, byGate: {}, byCode: {} },
  };
  for (const message of messages) {
    messageTypes[message.type] = (messageTypes[message.type] ?? 0) + 1;
    if (message.type === 'assistant') addAssistantMetrics(totals, message);
  }
  const toolParts = readToolParts(db, sessionId, fromMs, toMs);
  for (const part of toolParts) addToolMetrics(totals, part);
  const firstMs = messages.length > 0 ? Math.min(...messages.map((m) => Number(m.time_created))) : fromMs;
  const lastMs = messages.length > 0 ? Math.max(...messages.map((m) => Number(m.time_updated ?? m.time_created))) : toMs;
  const totalTokens = totals.tokens.input + totals.tokens.output + totals.tokens.reasoning
    + totals.tokens.cacheRead + totals.tokens.cacheWrite;
  return {
    id: task.id,
    label: task.label ?? task.id,
    sessionId,
    session,
    commits: Array.isArray(task.commits) ? task.commits : [],
    briefBytes: Number.isInteger(task.briefBytes) ? task.briefBytes : null,
    window: { fromMs, toMs, configuredMs: toMs - fromMs },
    messages: {
      userTurns: messageTypes.user ?? 0,
      assistantSteps: totals.assistantSteps,
      compactions: messageTypes.compaction ?? 0,
      byType: messageTypes,
    },
    toolCalls: totals.toolCalls,
    questions: totals.questions,
    aegis: totals.aegis,
    gateEvents: totals.gateEvents,
    tokens: { ...totals.tokens, total: totalTokens },
    costUsd: Number(totals.costUsd.toFixed(8)),
    timing: {
      firstMessageMs: firstMs,
      lastMessageMs: lastMs,
      observedWallMs: lastMs - firstMs,
      modelMs: totals.modelMs,
      toolBusyMs: totals.toolBusyMs,
    },
  };
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const planPath = resolve(args.plan);
  const plan = readPlan(planPath);
  const sessionId = args.session ?? plan.sessionId ?? null;
  const hasTaskSessions = plan.tasks.every((task) => typeof task.sessionId === 'string' && task.sessionId.length > 0);
  if ((typeof sessionId !== 'string' || sessionId.length === 0) && !hasTaskSessions) throw new Error('missing_session');
  const dbPath = resolve(args.db ?? defaultDbPath());
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const session = typeof sessionId === 'string' ? querySession(db, sessionId) : null;
    const tasks = plan.tasks.map((task) => buildTaskMetrics(db, args.session ?? task.sessionId ?? sessionId, task));
    const output = {
      schema: 'aegis.flow_metrics.v1',
      generatedBy: 'benchmarks/flow/measure_session.mjs',
      source: { db: dbPath, session, plan: planPath, planSchema: plan.schema },
      tasks,
    };
    const serialized = `${JSON.stringify(output, null, 2)}\n`;
    if (args.out) {
      const outPath = resolve(args.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, serialized, 'utf8');
      process.stdout.write(`[AEGIS][FLOW] wrote ${outPath} (${tasks.length} task(s), ${Buffer.byteLength(serialized, 'utf8')} B)\n`);
    } else {
      process.stdout.write(serialized);
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`[AEGIS][FLOW] ERROR ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
