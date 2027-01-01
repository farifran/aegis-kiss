// Preset do Detector de ambiguidades (auditoria de instalação 2026-12-31):
// adaptador OpenAI-compatível embutido para o usuário não escrever host
// próprio. A chave NUNCA é gravada na config — só o NOME da variável de
// ambiente. Modelo que treina com requisições nunca é default: quem declara
// um recebe aviso explícito (só demanda sintética/não sensível).
import { createHash } from 'node:crypto';

export const DETECTOR_PRESET = 'openai-compatible';
export const DETECTOR_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const DETECTOR_DEFAULT_API_KEY_ENV = 'OPENAI_API_KEY';

// Conhecidos por treinar com requisições (medido 2026-12-30: training:true,
// zdr:false). Lista é piso, não teto: --detector-trains declara os demais.
const TRAINING_MODEL_PATTERNS = [/beam-contributor/u, /iceman-contributor/u];

export function isTrainingModel(model) {
  const id = String(model ?? '').trim().toLowerCase();
  return TRAINING_MODEL_PATTERNS.some((re) => re.test(id));
}

export function normalizeModelId(model) {
  return String(model ?? '').trim().toLowerCase().split('/').at(-1);
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
// Env que muda execução de subprocesso nunca entra por allowlist: o host do
// Detector é comando declarado, mas allowlist não vira vetor de preload.
const DANGEROUS_ENV_RE = /^(?:LD_|DYLD_|NODE_|PYTHON|RUBY|PERL|JAVA_TOOL_OPTIONS$|JDK_JAVA_OPTIONS$|GIT_SSH|DOTNET_|OPENSSL_CONF$|BASH_ENV$|ENV$|PATH$|HOME$|USER$|SHELL$|COMSPEC$|NPM_CONFIG_SCRIPT_SHELL$)/iu;

export function isValidEnvName(name) {
  return typeof name === 'string' && ENV_NAME_RE.test(name) && !DANGEROUS_ENV_RE.test(name);
}

export function validateDetectorBaseUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim().replace(/\/+$/u, '') : '';
  let url;
  try { url = new URL(text); } catch { throw new Error('invalid_detector_base_url'); }
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('invalid_detector_base_url:https_required');
  }
  if (url.username || url.password) throw new Error('invalid_detector_base_url:credentials_in_url');
  if (url.search || url.hash) throw new Error('invalid_detector_base_url:query_or_fragment');
  return url.href.replace(/\/+$/u, '');
}

/**
 * Monta o bloco ambiguityHunter do preset. Só nome da env da chave entra;
 * valor de chave passado por engano como nome é recusado pelo formato.
 */
function cleanDetectorModel(v) {
  if (typeof v !== 'string') return '';
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > 128) return '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return '';
  }
  return trimmed;
}

function assertDetectorModels(detectorModel, robot) {
  if (!detectorModel) throw new Error('missing_detector_model');
  if (!robot) throw new Error('missing_robot_model');
  if (normalizeModelId(detectorModel) === normalizeModelId(robot)) throw new Error('detector_model_equals_robot_model');
}

function assertDetectorMaxQuestions(maxQuestions) {
  const max = Number(maxQuestions);
  if (!Number.isInteger(max) || max < 1 || max > 3) throw new Error('invalid_detector_max_questions');
}

/** @param {{ model?: string, robotModel?: string, baseUrl?: string, apiKeyEnv?: string, maxQuestions?: number, trainsOnRequests?: boolean }} [options] */
export function buildDetectorPreset({
  model, robotModel, baseUrl = DETECTOR_DEFAULT_BASE_URL,
  apiKeyEnv = DETECTOR_DEFAULT_API_KEY_ENV, maxQuestions = 2, trainsOnRequests = false,
} = {}) {
  const cleanModel = cleanDetectorModel;
  const detectorModel = cleanModel(model);
  const robot = cleanModel(robotModel);
  assertDetectorModels(detectorModel, robot);
  if (!isValidEnvName(apiKeyEnv)) throw new Error('invalid_detector_api_key_env');
  assertDetectorMaxQuestions(maxQuestions);
  return {
    enabled: true,
    preset: DETECTOR_PRESET,
    baseUrl: validateDetectorBaseUrl(baseUrl),
    apiKeyEnv,
    model: detectorModel,
    robotModel: robot,
    maxQuestions: Number(maxQuestions),
    trainsOnRequests: trainsOnRequests === true || isTrainingModel(detectorModel),
    envAllowlist: [apiKeyEnv],
  };
}

export function isPrivateDetectorHost(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1'
      || host === 'metadata.google.internal'
      || /^127\./u.test(host) || /^10\./u.test(host) || /^192\.168\./u.test(host)
      || /^172\.(?:1[6-9]|2\d|3[01])\./u.test(host) || host === '169.254.169.254';
  } catch { return false; }
}

/**
 * Próximo passo exato quando a env da chave não existe. É instrução de CLI:
 * o instalador/doctor nunca pede a chave no chat e nunca grava o valor —
 * a config guarda só o NOME da env; o valor vive no ambiente onde o Aegis roda.
 */
export function detectorApiKeySetupHint(apiKeyEnv, command = 'aegis') {
  if (!isValidEnvName(apiKeyEnv)) return 'Corrija o nome da env da chave do Detector (apiKeyEnv) na config.';
  return `Próximo passo no CLI/terminal onde o Aegis roda (nunca no chat): defina a chave só no ambiente — macOS/Linux: export ${apiKeyEnv}="<sua chave>"; PowerShell: $env:${apiKeyEnv}="<sua chave>" — depois rode ${command} doctor. Não cole a chave no chat nem grave o valor em config/repo; o Aegis guarda só o nome ${apiKeyEnv}. Para persistir entre sessões, configure essa env nas variáveis/segredos da IDE ou do sistema.`;
}

export function detectorWarnings(config) {
  const warnings = [];
  if (!config?.enabled) return warnings;
  if (config.trainsOnRequests || isTrainingModel(config.model)) {
    warnings.push(`Detector ${config.model} treina com requisições: use só demanda sintética/não sensível, nunca código pessoal.`);
  }
  if (config.baseUrl && isPrivateDetectorHost(config.baseUrl)) {
    warnings.push(`Detector aponta para host privado/local (${new URL(config.baseUrl).host}): confirme que é o seu modelo local, não destino de config clonada.`);
  }
  if (config.apiKeyEnv && !/_API_KEY$/u.test(config.apiKeyEnv)) {
    warnings.push(`Env da chave do Detector (${config.apiKeyEnv}) não segue o padrão *_API_KEY: confirme que não é credencial de outro serviço.`);
  }
  return warnings;
}

/**
 * Chamada OpenAI-compatível do preset com o `usage` bruto do provider
 * (tokens/custo quando ele retorna; null quando ausente — nunca estimado).
 * fetch injetável p/ teste; timeout via AbortSignal; erro nunca carrega a
 * chave nem o corpo bruto da resposta.
 */
function detectorRequest(config, messages, { env, fetchImpl }) {
  const baseUrl = validateDetectorBaseUrl(config?.baseUrl ?? '');
  if (!isValidEnvName(config?.apiKeyEnv)) throw new Error('detector_api_key_env_invalid');
  const apiKey = env?.[config.apiKeyEnv];
  if (typeof apiKey !== 'string' || !apiKey) throw new Error(`detector_api_key_missing:${config.apiKeyEnv}`);
  if (!/^[!-~]+$/u.test(apiKey)) throw new Error('detector_api_key_invalid_format');
  if (typeof fetchImpl !== 'function') throw new Error('detector_fetch_unavailable');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
  if (new URL(baseUrl).hostname === 'opencode.ai') {
    const digest = createHash('sha256').update(JSON.stringify({ model: config.model, messages })).digest('hex');
    headers['x-opencode-session'] = `ses_aegis_${digest.slice(0, 32)}`;
  }
  return { baseUrl, headers, model: config.model, messages };
}

async function postDetectorChat(request, { maxTokens, timeoutMs, fetchImpl }) {
  try {
    return await fetchImpl(`${request.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify({ model: request.model, messages: request.messages, max_tokens: maxTokens, temperature: 0 }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { throw new Error('detector_request_failed'); }
}

function detectorUsageObject(data) {
  if (!data?.usage || typeof data.usage !== 'object' || Array.isArray(data.usage)) return null;
  return data.usage;
}

async function detectorResponseText(response) {
  if (!response?.ok) throw new Error(`detector_http_${response?.status ?? 'unknown'}`);
  const text = await response.text().catch(() => '');
  if (text.length > 1_048_576) throw new Error('detector_response_too_large');
  return text;
}

async function parseDetectorResponse(response) {
  const text = await detectorResponseText(response);
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('detector_empty_response');
  const usage = detectorUsageObject(data);
  return { content, usage };
}

export async function callDetectorPresetWithUsage(config, messages, {
  maxTokens = 8192, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 120_000,
} = {}) {
  const request = detectorRequest(config, messages, { env, fetchImpl });
  const response = await postDetectorChat(request, { maxTokens, timeoutMs, fetchImpl });
  return parseDetectorResponse(response);
}

export async function callDetectorPreset(config, messages, options = {}) {
  const { content } = await callDetectorPresetWithUsage(config, messages, options);
  return content;
}
