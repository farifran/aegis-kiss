// Generic OpenAI-compatible robot client for sweep units.
// The API key is read from the configured env var and never logged.
import process from 'node:process';

export const DEFAULT_ROBOT = Object.freeze({
  baseUrl: 'https://opencode.ai/zen/go/v1',
  model: 'glm-5.3',
  apiKeyEnv: 'OPENCODE_API_KEY',
  reasoningEffort: 'low',
  maxTokens: 16384,
  responseFormat: 'json_object',
  timeoutMs: 180_000,
});

const PRICE_INPUT = 1.4 / 1e6;
const PRICE_CACHE_READ = 0.26 / 1e6;
const PRICE_OUTPUT = 4.4 / 1e6;

function redactSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join('[redacted]');
  }
  return out;
}

export function resolveRobotConfig(demandRobot = {}, env = process.env) {
  const cfg = { ...DEFAULT_ROBOT, ...(demandRobot && typeof demandRobot === 'object' ? demandRobot : {}) };
  const keyName = typeof cfg.apiKeyEnv === 'string' && cfg.apiKeyEnv ? cfg.apiKeyEnv : DEFAULT_ROBOT.apiKeyEnv;
  const apiKey = typeof env?.[keyName] === 'string' ? env[keyName] : '';
  return {
    baseUrl: String(cfg.baseUrl || DEFAULT_ROBOT.baseUrl).replace(/\/$/, ''),
    model: String(cfg.model || DEFAULT_ROBOT.model),
    apiKeyEnv: keyName,
    apiKey,
    reasoningEffort: cfg.reasoningEffort || DEFAULT_ROBOT.reasoningEffort,
    maxTokens: Number.isFinite(cfg.maxTokens) && cfg.maxTokens > 0 ? cfg.maxTokens : DEFAULT_ROBOT.maxTokens,
    responseFormat: cfg.responseFormat || DEFAULT_ROBOT.responseFormat,
    timeoutMs: Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : DEFAULT_ROBOT.timeoutMs,
    sessionId: typeof cfg.sessionId === 'string' ? cfg.sessionId : 'ses_aegis_sweep',
  };
}

export function parseJsonSafe(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, reason: 'json_vazio', value: null };
  try {
    return { ok: true, reason: null, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, reason: `json_invalido:${String(err.message || err)}`, value: null };
  }
}

export function parseRobotEdits(content) {
  let cleaned = String(content || '').trim();
  if (!cleaned) return [];
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) cleaned = fence[1].trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  const parsed = parseJsonSafe(cleaned);
  if (!parsed.ok || !parsed.value || !Array.isArray(parsed.value.edits)) return [];
  return parsed.value.edits;
}

export function buildSweepMessages({ instruction, file, points, content, typeContext, repair }) {
  const numbered = String(content || '').split('\n').map((line, i) => `${i + 1}: ${line}`).join('\n');
  const focal = (points || []).map((p) => (
    `- Line ${p.line}:${p.column} [${p.type}] ${p.message}`
  )).join('\n');
  const system = [
    'You are a senior engineer applying a whole-system sweep demand.',
    'STRICT RULES:',
    '1. Resolve the listed focal points in the target file.',
    '2. NEVER add eslint-disable, @ts-ignore, @ts-expect-error, or @ts-nocheck.',
    '3. NEVER skip, delete, or weaken tests.',
    '4. NEVER edit lint/ts/package config files.',
    '5. NEVER forge a human seal or write harness seal artifacts.',
    '6. Preserve runtime behavior. Typecheck must stay green.',
    '7. Respond ONLY with JSON: {"edits":[{"old":"exact substring from file","new":"replacement"}]}.',
    '8. Each "old" MUST appear verbatim and uniquely. Do not include line-number prefixes in old/new.',
    '9. NEVER add non-null assertions (`!`). Prefer a guard, a default value, or narrowing. A new `!` leaves the point unresolved.',
    '10. In tests, NEVER wrap assertions in `if` that can skip them. Use an assertion that fails when the value is missing.',
    '11. Prefer real types over `as unknown as`. Extra `as unknown as` is recorded for human review.',
    '',
    'Demand instruction:',
    String(instruction || ''),
  ].join('\n');
  const user = repair
    ? [
      `Your previous edits to ${file} failed cheap proof:`,
      String(repair),
      '',
      'Current file content:',
      '---file---',
      String(content || ''),
      '---end---',
      'Return ONLY {"edits":[{"old":"...","new":"..."}]}.',
    ].join('\n')
    : [
      `Target file: ${file}`,
      `Focal points (${(points || []).length}):`,
      focal || '(none)',
      typeContext ? `\nRelevant local type definitions:\n---types---\n${typeContext}\n---end---` : '',
      '',
      'Full file content (line numbers are reference only; DO NOT put them in old/new):',
      '---file---',
      numbered,
      '---end---',
      'Return ONLY {"edits":[{"old":"...","new":"..."}]}.',
    ].filter(Boolean).join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function usageFrom(data) {
  const usage = data?.usage || {};
  const promptTokens = usage.prompt_tokens || 0;
  const completionTokens = usage.completion_tokens || 0;
  const totalTokens = usage.total_tokens || (promptTokens + completionTokens);
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens || usage.opencode?.tokens?.cache_read || 0;
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens || usage.opencode?.tokens?.reasoning || 0;
  const allowance = typeof usage.opencode?.allowance === 'number'
    ? usage.opencode.allowance
    : ((promptTokens - cachedTokens) * PRICE_INPUT + cachedTokens * PRICE_CACHE_READ + completionTokens * PRICE_OUTPUT);
  return {
    promptTokens, completionTokens, totalTokens, cachedTokens, reasoningTokens,
    allowanceUsd: allowance,
    listCostUsd: typeof usage.opencode?.list_cost === 'number' ? usage.opencode.list_cost : allowance,
    cashUsd: typeof usage.cost === 'number' ? usage.cost : 0,
  };
}

export async function callOpenAiCompatible(config, messages, reqTag, fetchImpl = fetch) {
  if (!config?.apiKey) {
    const err = new Error(`missing_api_key_env:${config?.apiKeyEnv || DEFAULT_ROBOT.apiKeyEnv}`);
    err.code = 'missing_api_key';
    throw err;
  }
  const url = `${config.baseUrl}/chat/completions`;
  const t0 = Date.now();
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'aegis-sweep/0.1.0',
      'x-opencode-session': config.sessionId,
      'x-opencode-request': String(reqTag || 'sweep'),
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      temperature: 0,
      max_tokens: config.maxTokens,
      reasoning_effort: config.reasoningEffort,
      response_format: { type: config.responseFormat },
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(redactSecrets(`HTTP ${res.status}: ${text.slice(0, 300)}`, [config.apiKey]));
  }
  const parsedBody = parseJsonSafe(text);
  if (!parsedBody.ok) {
    return {
      content: '',
      parseError: parsedBody.reason,
      elapsedMs: Date.now() - t0,
      promptTokens: 0, completionTokens: 0, totalTokens: 0,
      cachedTokens: 0, reasoningTokens: 0,
      allowanceUsd: 0, listCostUsd: 0, cashUsd: 0,
    };
  }
  const data = parsedBody.value;
  return {
    content: data?.choices?.[0]?.message?.content || '',
    elapsedMs: Date.now() - t0,
    ...usageFrom(data),
  };
}

function fakeReply(next) {
  if (!next) {
    return {
      content: '{"edits":[]}',
      promptTokens: 0, completionTokens: 0, totalTokens: 0,
      cachedTokens: 0, reasoningTokens: 0,
      allowanceUsd: 0, listCostUsd: 0, cashUsd: 0, elapsedMs: 0,
    };
  }
  if (next instanceof Error) throw next;
  return {
    content: typeof next === 'string' ? next : JSON.stringify(next),
    promptTokens: next.promptTokens || 10,
    completionTokens: next.completionTokens || 10,
    totalTokens: next.totalTokens || 20,
    cachedTokens: 0, reasoningTokens: 0,
    allowanceUsd: next.allowanceUsd || 0,
    listCostUsd: 0, cashUsd: 0, elapsedMs: 1,
  };
}

export function createFakeRobot(script = []) {
  const handler = typeof script === 'function' ? script : null;
  const queue = Array.isArray(script) ? [...script] : [];
  return {
    kind: 'fake',
    calls: 0,
    prompts: [],
    async complete(messages) {
      this.calls += 1;
      this.prompts.push(messages);
      const next = handler ? await handler(messages, this.calls) : queue.shift();
      return fakeReply(next);
    },
  };
}

export function createLiveRobot(config, fetchImpl = fetch) {
  return {
    kind: 'live',
    calls: 0,
    async complete(messages, reqTag) {
      this.calls += 1;
      return callOpenAiCompatible(config, messages, reqTag, fetchImpl);
    },
  };
}
