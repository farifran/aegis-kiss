import { Buffer } from 'node:buffer';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import process from 'node:process';
import { sha256 } from './canonical_json.mjs';
import { computeContractDigest, extractAuthorizedPaths, readSafeContractText } from './contract_verifier.mjs';
import { loadProjectConfig, resolveRuntimePaths, resolveSourceRoots, writeFileAtomic } from './workspace_observer.mjs';

const reviewStampSchema = 'aegis.contract_reviewed.v1';
const maxBriefBytes = 14_336;
const maxArchBytes = 4_096;
const maxAuthorizedSourceBytes = 32_768;
const maxSingleSourceBytes = 12_288;
const maxLocalEnvBytes = 65_536;

const modelRatesPerMillion = {
  'muse-ember-1.0': { in: 0.10, cache: 0.004, out: 0.50 },
  'deepseek-v4.1-flash': { in: 0.12, cache: 0.0024, out: 0.48 },
  'gpt-6-luna': { in: 0.10, cache: 0.01, out: 0.50 },
  'glm-5.3-flash': { in: 0.15, cache: 0.03, out: 0.50 },
  'gemini-3.5-flash-lite': { in: 0.30, cache: 0.03, out: 2.50 },
};

const reviewRoles = [
  {
    id: 'architecture-scope',
    title: 'Arquitetura & Escopo',
    system: [
      'Você é um auditor somente-leitura de Arquitetura e Escopo do Aegis.',
      'Audite o contract.md comparando-o com ARCHITECTURE.md, brief.md e os ARQUIVOS REAIS anexados.',
      'Verifique: violações de regras [hard]/[default], arquivos [novo] desnecessários (PARSIMONY), arquivos fora do escopo real e contradições com o código anexado.',
      'Nunca invente comportamentos ausentes no código anexado. Responda em PT-BR com no máximo 5 bullets curtos e acionáveis (citando path:L# quando aplicável) ou exatamente "SEM_ACHADOS".',
    ].join(' '),
  },
  {
    id: 'code-edge-cases',
    title: 'Código Real & Casos de Borda',
    system: [
      'Você é um auditor somente-leitura de Código Real e Casos de Borda do Aegis.',
      'Confronte cada afirmação e decisão do contract.md diretamente com as linhas reais dos arquivos anexados.',
      'Sinalize: premissas invertidas, comportamentos já existentes que o contrato proibiria/quebraria por engano, estados de erro/limites ausentes e efeitos colaterais em chamadores.',
      'Nunca opine contra código que não foi anexado. Responda em PT-BR com no máximo 5 bullets curtos e acionáveis (citando path:L#) ou exatamente "SEM_ACHADOS".',
    ].join(' '),
  },
  {
    id: 'falsifiability-ac',
    title: 'Falsificabilidade AC-1..N',
    system: [
      'Você é um auditor somente-leitura de Provas Falsificáveis do Aegis.',
      'Audite cada cenário AC-1..N do contract.md: verifique se exercita o ramo real do Dado:, se falharia caso o bug/propriedade quebrasse, se cobre sucesso/falha/limite/entrada malformada e se evita oráculos contaminados ou asserções rasas.',
      'Responda em PT-BR com no máximo 5 bullets curtos e acionáveis (citando AC-*) ou exatamente "SEM_ACHADOS".',
    ].join(' '),
  },
];

function readSafeSmallText(absPath, maxBytes) {
  try {
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = readFileSync(absPath, 'utf8').replace(/\r\n?/gu, '\n');
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
    return `${raw.slice(0, maxBytes)}\n... [truncado em ${maxBytes} bytes]`;
  } catch {
    return null;
  }
}

function loadAuthorizedSourceSnippets(repositoryRoot, authorizedPaths) {
  const realRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  const included = [];
  let usedBytes = 0;

  for (const relPath of authorizedPaths) {
    if (usedBytes >= maxAuthorizedSourceBytes) break;
    const abs = resolve(realRoot, relPath);
    if (!abs.startsWith(prefix) || !existsSync(abs)) continue;
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const realAbs = realpathSync(abs);
      if (!realAbs.startsWith(prefix)) continue;
      const budget = Math.min(maxSingleSourceBytes, maxAuthorizedSourceBytes - usedBytes);
      const text = readSafeSmallText(realAbs, budget);
      if (!text) continue;
      const numbered = text.split('\n').map((l, i) => `${i + 1} | ${l}`).join('\n');
      usedBytes += Buffer.byteLength(numbered, 'utf8');
      included.push({ path: relPath, content: numbered });
    } catch {
      // ignora arquivo ilegível
    }
  }
  return included;
}

export function readContractReviewStamp(stampPath) {
  let stats;
  try {
    stats = lstatSync(stampPath);
  } catch {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return null;
  try {
    const parsed = JSON.parse(readFileSync(stampPath, 'utf8'));
    if (parsed?.schema !== reviewStampSchema || typeof parsed.contractDigest !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function computeBriefCycleKey(briefMetaPath) {
  let stats;
  try {
    stats = lstatSync(briefMetaPath);
  } catch {
    return 'NO_BRIEF';
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return 'NO_BRIEF';
  try {
    const parsed = JSON.parse(readFileSync(briefMetaPath, 'utf8'));
    const intent = typeof parsed?.intent === 'string' ? parsed.intent : '';
    const snapshot = typeof parsed?.sourceSnapshotDigest === 'string' ? parsed.sourceSnapshotDigest : '';
    if (!intent && !snapshot) return 'NO_BRIEF';
    return sha256(`${intent}\n${snapshot}`);
  } catch {
    return 'NO_BRIEF';
  }
}

export function isContractReviewedForDigest(stampPath, contractText) {
  const stamp = readContractReviewStamp(stampPath);
  if (!stamp) return false;
  return stamp.contractDigest === computeContractDigest(contractText);
}

export function isContractReviewedForCycle(stampPath, briefMetaPath) {
  const stamp = readContractReviewStamp(stampPath);
  if (!stamp || typeof stamp.cycleKey !== 'string') return false;
  return stamp.cycleKey === computeBriefCycleKey(briefMetaPath);
}

function estimateCostUsd(model, totals) {
  const rates = modelRatesPerMillion[model];
  if (!rates) return null;
  const usd = (totals.inputTokens * rates.in + totals.cachedTokens * rates.cache + totals.outputTokens * rates.out) / 1_000_000;
  return Number(usd.toFixed(6));
}

function extractFindingsLines(text) {
  const clean = String(text ?? '').trim();
  if (!clean || /^SEM_ACHADOS\.?$/iu.test(clean)) return [];
  return clean
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^SEM_ACHADOS\.?$/iu.test(line));
}

function zeroUsage() {
  return { inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0 };
}

function buildAuditorErrorResult(role, durationMs, error) {
  return {
    id: role.id,
    title: role.title,
    ok: false,
    durationMs,
    error,
    findings: [],
    usage: zeroUsage(),
  };
}

function extractAuditorUsage(data) {
  const usage = data && typeof data === 'object' && data.usage ? data.usage : {};
  const promptDetails = usage.prompt_tokens_details ?? {};
  const completionDetails = usage.completion_tokens_details ?? {};
  const cachedTokens = Number(promptDetails.cached_tokens ?? usage.cache_read_tokens ?? 0);
  const promptTokens = Number(usage.prompt_tokens ?? 0);
  const inputTokens = Math.max(0, promptTokens - cachedTokens);
  const outputTokens = Number(usage.completion_tokens ?? 0);
  const reasoningTokens = Number(completionDetails.reasoning_tokens ?? 0);
  return { inputTokens, cachedTokens, outputTokens, reasoningTokens };
}

async function callAuditor({ role, config, apiKey, userPayload, fetchImpl, nowMs = () => 0 }) {
  const t0 = nowMs();
  const body = {
    model: config.model,
    temperature: 0,
    ...(config.effort ? { reasoning_effort: config.effort } : {}),
    messages: [
      { role: 'system', content: role.system },
      { role: 'user', content: userPayload },
    ],
  };
  const timeoutSignal = globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(config.timeoutMs) : undefined;
  const res = await fetchImpl(config.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: timeoutSignal,
  });
  const durationMs = Math.max(0, Math.round(nowMs() - t0));
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 200);
    const errMsg = `HTTP ${res.status}${errText ? `: ${errText}` : ''}`;
    return buildAuditorErrorResult(role, durationMs, errMsg);
  }
  const data = await res.json();
  const content = String(data?.choices?.[0]?.message?.content ?? '').trim();
  return {
    id: role.id,
    title: role.title,
    ok: true,
    durationMs,
    error: null,
    findings: extractFindingsLines(content),
    rawContent: content,
    usage: extractAuditorUsage(data),
  };
}

function resolveCachedReviewResult({ stampPath, contractDigest, cycleKey, auto }) {
  const existing = readContractReviewStamp(stampPath);
  if (!existing) return null;
  let code = null;
  if (existing.contractDigest === contractDigest) {
    code = 'REVIEW_CACHED';
  } else if (auto && existing.cycleKey === cycleKey) {
    code = 'REVIEW_ALREADY_DONE_IN_CYCLE';
  }
  if (!code) return null;
  return {
    ok: true,
    skipped: false,
    cached: true,
    code,
    contractDigest,
    cycleKey,
    model: existing.model,
    effort: existing.effort,
    totalDurationMs: 0,
    totals: existing.totals,
    estimatedUsd: existing.estimatedUsd ?? null,
    roles: existing.roles ?? [],
    findingsCount: existing.findingsCount ?? 0,
  };
}

function buildReviewPayload({ repositoryRoot, contractText, targetBrief, projectConfig }) {
  const effectiveRoots = resolveSourceRoots(repositoryRoot);
  const { authorizedPaths } = extractAuthorizedPaths(contractText ?? '', effectiveRoots, repositoryRoot, projectConfig.protectedPaths);
  const sourceSnippets = loadAuthorizedSourceSnippets(repositoryRoot, authorizedPaths);
  const briefText = readSafeSmallText(targetBrief, maxBriefBytes);
  const archText = readSafeSmallText(resolve(repositoryRoot, 'ARCHITECTURE.md'), maxArchBytes);

  const payloadParts = ['## contract.md (sob revisão)', contractText];
  if (archText) payloadParts.push('## ARCHITECTURE.md', archText);
  if (briefText) payloadParts.push('## brief.md', briefText);
  if (sourceSnippets.length > 0) {
    payloadParts.push('## Arquivos reais autorizados em ## Arquivos (evidência literal em disco)');
    for (const s of sourceSnippets) {
      payloadParts.push(`### ${s.path}\n\`\`\`\n${s.content}\n\`\`\``);
    }
  }
  return {
    userPayload: payloadParts.join('\n\n'),
    attachedSources: sourceSnippets.map((s) => s.path),
  };
}

function aggregateRoleTotals(roles) {
  return roles.reduce(
    (acc, r) => ({
      inputTokens: acc.inputTokens + (r.usage?.inputTokens ?? 0),
      cachedTokens: acc.cachedTokens + (r.usage?.cachedTokens ?? 0),
      outputTokens: acc.outputTokens + (r.usage?.outputTokens ?? 0),
      reasoningTokens: acc.reasoningTokens + (r.usage?.reasoningTokens ?? 0),
    }),
    zeroUsage(),
  );
}

async function executeAuditorsParallel({ reviewCfg, apiKey, userPayload, fetchImpl, readNowMs }) {
  const t0 = readNowMs();
  const roles = await Promise.all(
    reviewRoles.map((role) =>
      callAuditor({ role, config: reviewCfg, apiKey, userPayload, fetchImpl, nowMs: readNowMs }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        return buildAuditorErrorResult(role, 0, message);
      }),
    ),
  );
  const totalDurationMs = Math.max(0, Math.round(readNowMs() - t0));
  const totals = aggregateRoleTotals(roles);
  return {
    roles,
    totalDurationMs,
    totals,
    estimatedUsd: estimateCostUsd(reviewCfg.model, totals),
    anySucceeded: roles.some((r) => r.ok),
    findingsCount: roles.reduce((sum, r) => sum + r.findings.length, 0),
  };
}

function buildDisabledReviewResult() {
  return {
    ok: true,
    skipped: true,
    cached: false,
    code: 'REVIEW_DISABLED',
    reason: 'contractReview não está habilitado em .harness/config/project.json.',
    fixHint: 'Adicione "contractReview": { "enabled": true, "model": "muse-ember-1.0" } em .harness/config/project.json.',
    roles: [],
    findingsCount: 0,
  };
}

function buildMissingContractResult(targetContract) {
  return {
    ok: false,
    skipped: false,
    cached: false,
    code: 'CONTRACT_MISSING',
    reason: `Contrato ausente ou inválido em ${targetContract}.`,
    fixHint: 'Crie .harness/runtime/contract.md antes de rodar ./aegis review-contract.',
    roles: [],
    findingsCount: 0,
  };
}

function buildMissingApiKeyResult(apiKeyEnv) {
  return {
    ok: false,
    skipped: true,
    cached: false,
    code: 'REVIEW_API_KEY_MISSING',
    reason: `Variável de ambiente ${apiKeyEnv} ausente; revisão multiagente ignorada.`,
    fixHint: `Exporte ${apiKeyEnv} no ambiente, defina em .harness/local.env ou use --skip-review.`,
    roles: [],
    findingsCount: 0,
  };
}

function buildFailedReviewResult(reviewCfg, exec) {
  return {
    ok: false,
    skipped: false,
    cached: false,
    code: 'REVIEW_REQUEST_FAILED',
    reason: `Todos os auditores falharam (${exec.roles.map((r) => `${r.id}: ${r.error}`).join('; ')}).`,
    fixHint: 'Verifique conectividade/chave ou rode ./aegis verify-contract --dry-run --skip-review.',
    model: reviewCfg.model,
    effort: reviewCfg.effort,
    totalDurationMs: exec.totalDurationMs,
    totals: exec.totals,
    estimatedUsd: exec.estimatedUsd,
    roles: exec.roles,
    findingsCount: 0,
  };
}

async function persistAndBuildReviewResult({ targetStamp, contractDigest, cycleKey, reviewCfg, attachedSources, exec }) {
  const compactRoles = exec.roles.map(({ id, title, ok, durationMs, error, findings, usage }) => ({
    id, title, ok, durationMs, error, findings, usage,
  }));
  const stampRecord = {
    schema: reviewStampSchema,
    contractDigest,
    cycleKey,
    model: reviewCfg.model,
    effort: reviewCfg.effort,
    attachedSources,
    totalDurationMs: exec.totalDurationMs,
    totals: exec.totals,
    estimatedUsd: exec.estimatedUsd,
    findingsCount: exec.findingsCount,
    roles: compactRoles,
  };
  await writeFileAtomic(targetStamp, `${JSON.stringify(stampRecord, null, 2)}\n`);
  return {
    ok: true,
    skipped: false,
    cached: false,
    code: exec.findingsCount > 0 ? 'REVIEW_FINDINGS' : 'REVIEW_CLEAN',
    contractDigest,
    cycleKey,
    model: reviewCfg.model,
    effort: reviewCfg.effort,
    attachedSources,
    totalDurationMs: exec.totalDurationMs,
    totals: exec.totals,
    estimatedUsd: exec.estimatedUsd,
    findingsCount: exec.findingsCount,
    roles: compactRoles,
  };
}

function resolveReviewOptions(options) {
  const repositoryRoot = options.repositoryRoot ?? process.cwd();
  const paths = resolveRuntimePaths(repositoryRoot);
  return {
    repositoryRoot,
    force: Boolean(options.force),
    auto: Boolean(options.auto),
    env: options.env ?? process.env,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    readNowMs: typeof options.nowMs === 'function' ? options.nowMs : () => 0,
    targetContract: options.contractPath ?? paths.contractMdPath,
    targetBrief: options.briefPath ?? paths.briefMdPath,
    targetBriefMeta: options.briefMetaPath ?? paths.briefMetaPath,
    targetStamp: options.stampPath ?? paths.contractReviewedPath,
  };
}

function stripEnvQuotesAndInlineComment(rawValue) {
  const quote = rawValue[0];
  if (quote === '"' || quote === "'") {
    const closeIdx = rawValue.indexOf(quote, 1);
    if (closeIdx > 0) {
      const trailing = rawValue.slice(closeIdx + 1).trim();
      if (!trailing || trailing.startsWith('#')) {
        return rawValue.slice(1, closeIdx).trim();
      }
    }
  }
  const commentIdx = rawValue.search(/\s+#/u);
  return (commentIdx >= 0 ? rawValue.slice(0, commentIdx) : rawValue).trim();
}

function parseSingleEnvKey(rawText, targetKey) {
  if (typeof targetKey !== 'string' || !targetKey) return '';
  let resolved = '';
  for (const line of rawText.replace(/\r\n?/gu, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const body = /^export\s+/u.test(trimmed) ? trimmed.replace(/^export\s+/u, '').trim() : trimmed;
    const eqIdx = body.indexOf('=');
    if (eqIdx <= 0) continue;
    if (body.slice(0, eqIdx).trim() !== targetKey) continue;
    resolved = stripEnvQuotesAndInlineComment(body.slice(eqIdx + 1).trim());
  }
  return resolved;
}

function readLocalEnvKey(repositoryRoot, apiKeyEnv) {
  if (!repositoryRoot || typeof apiKeyEnv !== 'string' || !apiKeyEnv) return '';
  const { localEnvPath } = resolveRuntimePaths(repositoryRoot);
  try {
    const realRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
    const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    const st = lstatSync(localEnvPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxLocalEnvBytes) return '';
    const realEnvPath = realpathSync(localEnvPath);
    if (!realEnvPath.startsWith(prefix)) return '';
    const raw = readFileSync(realEnvPath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > maxLocalEnvBytes) return '';
    return parseSingleEnvKey(raw, apiKeyEnv);
  } catch {
    return '';
  }
}

/**
 * Resolve a chave da API de revisão exclusivamente para `apiKeyEnv`,
 * priorizando `env` e usando `.harness/local.env` como fallback opcional.
 * @param {string} repositoryRoot
 * @param {Record<string, string | undefined> | undefined} env
 * @param {string} apiKeyEnv
 */
export function resolveReviewApiKey(repositoryRoot, env, apiKeyEnv) {
  const rawApiKey = env?.[apiKeyEnv];
  const fromEnv = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
  if (fromEnv) return fromEnv;
  return readLocalEnvKey(repositoryRoot, apiKeyEnv);
}

/**
 * Executa a revisão multiagente consultiva (3 auditores paralelos ancorados no código real)
 * sobre `.harness/runtime/contract.md` e grava o selo anti-loop `contract-reviewed.json`.
 * @param {{
 *   repositoryRoot?: string,
 *   contractPath?: string | null,
 *   briefPath?: string | null,
 *   briefMetaPath?: string | null,
 *   stampPath?: string | null,
 *   force?: boolean,
 *   auto?: boolean,
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof globalThis.fetch,
 *   nowMs?: () => number,
 * }} [options]
 */
export async function runContractReview(options = {}) {
  const {
    repositoryRoot,
    force,
    auto,
    env,
    fetchImpl,
    readNowMs,
    targetContract,
    targetBrief,
    targetBriefMeta,
    targetStamp,
  } = resolveReviewOptions(options);

  const projectConfig = loadProjectConfig(repositoryRoot);
  const reviewCfg = projectConfig.contractReview;
  if (!reviewCfg || !reviewCfg.enabled) return buildDisabledReviewResult();

  const contractRead = readSafeContractText(targetContract);
  if (contractRead.status !== 'OK') return buildMissingContractResult(targetContract);

  const contractDigest = computeContractDigest(contractRead.text);
  const cycleKey = computeBriefCycleKey(targetBriefMeta);
  if (!force) {
    const cached = resolveCachedReviewResult({ stampPath: targetStamp, contractDigest, cycleKey, auto });
    if (cached) return cached;
  }

  const apiKey = resolveReviewApiKey(repositoryRoot, env, reviewCfg.apiKeyEnv);
  if (!apiKey) return buildMissingApiKeyResult(reviewCfg.apiKeyEnv);

  const { userPayload, attachedSources } = buildReviewPayload({
    repositoryRoot,
    contractText: contractRead.text,
    targetBrief,
    projectConfig,
  });
  const exec = await executeAuditorsParallel({ reviewCfg, apiKey, userPayload, fetchImpl, readNowMs });
  if (!exec.anySucceeded) return buildFailedReviewResult(reviewCfg, exec);

  return persistAndBuildReviewResult({ targetStamp, contractDigest, cycleKey, reviewCfg, attachedSources, exec });
}

function formatModelTag(model, effort) {
  return `${model}${effort ? `/${effort}` : ''}`;
}

function formatCachedReviewReport(result) {
  const modelTag = formatModelTag(result.model, result.effort);
  if (result.code === 'REVIEW_ALREADY_DONE_IN_CYCLE') {
    return `[AEGIS][REVIEW] CACHED_CYCLE (${modelTag}) revisão já realizada neste ciclo de brief; use ./aegis review-contract --force para reauditar.\n`;
  }
  return `[AEGIS][REVIEW] CACHED (${modelTag}, ${result.findingsCount} achado(s) já registrados para este digest)\n`;
}

function formatRoleReviewLines(roles) {
  const lines = [];
  for (const r of roles) {
    if (!r.ok) {
      lines.push(`- [${r.title}] erro: ${r.error}`);
    } else if (r.findings.length === 0) {
      lines.push(`- [${r.title}] sem achados.`);
    } else {
      lines.push(`- [${r.title}]:`);
      for (const f of r.findings.slice(0, 5)) {
        lines.push(`  ${f.startsWith('-') ? f : `- ${f}`}`);
      }
    }
  }
  return lines;
}

export function formatContractReviewReport(result) {
  if (result.skipped) {
    return `[AEGIS][REVIEW] SKIP [${result.code}] ${result.reason}${result.fixHint ? ` | Ação: ${result.fixHint}` : ''}\n`;
  }
  if (!result.ok) {
    return `[AEGIS][REVIEW] WARN [${result.code}] ${result.reason}${result.fixHint ? ` | Ação: ${result.fixHint}` : ''}\n`;
  }
  if (result.cached) {
    return formatCachedReviewReport(result);
  }
  const costTag = result.estimatedUsd !== null ? `, ~$${result.estimatedUsd.toFixed(5)}` : '';
  const srcCount = result.attachedSources?.length ?? 0;
  const statusTag = result.findingsCount > 0 ? 'FINDINGS' : 'CLEAN';
  const header = `[AEGIS][REVIEW] ${statusTag} (${formatModelTag(result.model, result.effort)}, ${(result.totalDurationMs / 1000).toFixed(1)}s, ${result.totals.inputTokens} in / ${result.totals.outputTokens} out${costTag}, ${srcCount} arquivo(s) fonte anexado(s))`;
  const lines = [header, ...formatRoleReviewLines(result.roles)];
  if (result.findingsCount > 0) {
    lines.push('- Ação: reconcilie os achados relevantes no .harness/runtime/contract.md e revalide com ./aegis verify-contract --dry-run antes de pedir o selo humano.');
  }
  return `${lines.join('\n')}\n`;
}
