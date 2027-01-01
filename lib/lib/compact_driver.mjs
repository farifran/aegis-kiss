// Driver compacto ligado ao fluxo real (2026-12-31).
// Antes: rascunho preenchido, caçador de ambiguidade e gate sintaxe/probe
// eram módulos testados que nada no produto importava — quem instalava não
// recebia o ganho medido. Este módulo é a fiação, sem camada nova:
// 1) rascunho do sistema vira o template pré-preenchido do submit_decision
//    (o modelo corrige; placeholder ecoado é rejeitado no contrato);
// 2) caçador opt-in roda no brief (pré-selo), via comando declarado pelo
//    host em .harness/config/project.json, env sanitizado, fail-open com
//    ledger; perguntas entram no questions.json existente vinculadas ao
//    digest da demanda e a proveniência sela em decisions;
// 3) gate sintaxe/probe roda no close sobre os arquivos autorizados JS,
//    antes do stage; probe só executa com selo válido, em subprocesso com
//    timeout e env sanitizado. Só sintaxe/truncamento/probe barra.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { evaluateAmbiguity, summarizeHunterLedger } from './ambiguity_hunter.mjs';
import { callDetectorPresetWithUsage, DETECTOR_PRESET, detectorWarnings, normalizeModelId } from './detector_preset.mjs';
import { canonicalDigest } from './canonical_json.mjs';
import { buildSystemDraft } from './restored_draft.mjs';
import { readSafeUtf8Text, removeSafePath, writeFileAtomicSafe } from './safe_fs.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { checkSyntax, delimiterBalance, summarizeGateLedger } from './syntax_probe_gate.mjs';
import { loadProjectConfig } from './workspace_observer.mjs';

const STDOUT_MAX_BYTES = 262_144;
const JS_FILE_RE = /\.(?:mjs|cjs|js)$/u;
const PROBE_TIMEOUT_MS = 10_000;

// Rascunho adaptado à forma do contrato: risk só aparece como "high",
// cenários main+boundary para corrigir com literais, authorizedFiles só
// com caminho NOMEADO na demanda (candidato do brief não pré-autoriza
// escopo). Digest recalculado sobre os campos adaptados = template real.
const TEST_PATH_RE = /(?:\.test\.|\.spec\.|(?:^|\/)tests?\/)/u;
function testCompanionFor(codePath, knownPaths) {
  const stem = codePath.split('/').at(-1).replace(/\.[^.]+$/u, '').toLowerCase();
  const known = knownPaths.find((p) => {
    if (!TEST_PATH_RE.test(p)) return false;
    const base = p.split('/').at(-1).toLowerCase().replace(/\.(test|spec)\.[^.]+$/u, '').replace(/^test_/u, '').replace(/\.[^.]+$/u, '');
    return base === stem;
  });
  if (known) return known;
  const m = codePath.match(/^(.*)\.(mjs|cjs|js|ts|tsx|jsx)$/u);
  if (m) return `${m[1]}.test.${m[2]}:novo`;
  const py = codePath.match(/^(.*\/)?([^/]+)\.py$/u);
  return py ? `${py[1] ?? ''}test_${py[2]}.py:novo` : null;
}
export function buildContractDraft(demand, knownPaths = []) {
  const draft = buildSystemDraft(demand, []);
  const { risk, ...rest } = draft.fields;
  const named = [...new Set(draft.fields.authorizedFiles)].slice(0, 4);
  // Check exige teste AC modificado: template autoriza código+teste juntos,
  // senão contrato sela impossível de fechar (fricção Askesis real).
  const withTests = [...named];
  for (const codePath of named) {
    if (TEST_PATH_RE.test(codePath)) continue;
    const companion = testCompanionFor(codePath, knownPaths);
    if (companion && !withTests.includes(companion)) withTests.push(companion);
  }
  const fields = {
    ...rest,
    authorizedFiles: withTests.slice(0, 6),
    scenarios: [
      ['main', '<fluxo>', '<dado literal da demanda>', '<quando>', '<resultado literal>'],
      ['boundary', '<limite>', '<estado>', '<quando>', '<erro ou resultado literal>'],
    ],
    ...(risk === 'high' ? { risk } : {}),
  };
  return { ...draft, fields, digest: canonicalDigest(fields), suggestedPaths: knownPaths.slice(0, 4) };
}

export function draftTemplate(demand, knownPaths = []) {
  return buildContractDraft(demand, knownPaths).fields;
}

export function demandDigest(demand) {
  return canonicalDigest({ demand: String(demand ?? '') });
}

// Pergunta do caçador -> questions.json existente, vinculada à demanda.
// Tamanho/opção vazia filtrados aqui: estado gigante sumia em silêncio na
// leitura (teto 64 KB) e opção '' quebrava o schema.
export function hunterQuestionsToState(result, demand = '') {
  const questions = (result.questions ?? [])
    .filter((q) => q.question.length <= 1000 && q.options.every((o) => o.trim().length > 0 && o.length <= 200))
    .map((q) => ({
      assumption: q.question,
      challenge: q.why_material || 'A escolha muda o resultado observável.',
      consequence: 'Se a regra assumida estiver errada, o carimbo sai errado e o retrabalho aparece depois.',
      evidence: `UNKNOWN: ${q.field || 'regra'} não definida na demanda`,
      options: q.options,
      recommended: 0,
      recommendedReason: 'Default registrado do caçador; humano decide (null = default, sem escolha humana).',
      default: q.options[0],
    }));
  return {
    trigger: 'material_gap', source: 'ambiguity_hunter',
    demandDigest: demandDigest(demand), questions, answers: null,
    hunterLedger: result.ledger ?? null,
  };
}

function killGroup(child) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* já morreu */ } }
}

function runCommand(command, payload, { timeoutMs, cwd, env }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command[0], command.slice(1), {
      shell: false, cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks = [];
    let total = 0;
    let stderrTail = '';
    let settled = false;
    const finish = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value); } };
    const timer = setTimeout(() => { killGroup(child); finish(rejectPromise, new Error(`command_timeout_${timeoutMs}ms`)); }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      total += chunk.length;
      if (total > STDOUT_MAX_BYTES) { killGroup(child); finish(rejectPromise, new Error('command_output_too_large')); return; }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk}`.slice(-500); });
    child.on('error', (err) => finish(rejectPromise, err));
    child.on('close', (code) => {
      if (code !== 0) { finish(rejectPromise, new Error(`command_exit_${code}: ${stderrTail.trim().slice(-200)}`)); return; }
      finish(resolvePromise, Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

function hunterContent(stdout) {
  const text = String(stdout ?? '').trim();
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.content === 'string') {
      // Host pode devolver usage do provider ao lado do content; ele vai
      // ao ledger como veio (normalizado lá), nunca estimado aqui.
      return parsed.usage && typeof parsed.usage === 'object'
        ? { content: parsed.content, usage: parsed.usage }
        : parsed.content;
    }
  } catch { /* texto puro */ }
  return text;
}

function hunterGuardError(config) {
  if (config.error) return config.error;
  if (!config.model || !config.robotModel) return 'hunter_model_and_robotModel_required';
  if (normalizeModelId(config.model) === normalizeModelId(config.robotModel)) return 'hunter_model_equals_robot_model';
  if (config.preset === DETECTOR_PRESET) {
    if (!config.baseUrl || !config.apiKeyEnv) return 'hunter_preset_incomplete';
    return null;
  }
  if (!Array.isArray(config.command) || config.command.length === 0) return 'hunter_command_not_configured';
  return null;
}

function readExistingQuestions(paths) {
  try {
    const read = readSafeUtf8Text(resolve(paths.runtimeDir, 'questions.json'), { repositoryRoot: paths.root, maxBytes: 65536 });
    if (read.status !== 'OK') return null;
    const parsed = JSON.parse(/** @type {string} */ (read.text));
    return parsed && Array.isArray(parsed.questions) ? parsed : null;
  } catch { return null; }
}

/**
 * Caçador opt-in pré-selo. Desligado = não roda. Ligado com config inválida,
 * mesmo modelo ou comando falhando = failed_open no ledger, nunca bloqueia.
 * Pergunta respondida da mesma demanda nunca é destruída por re-brief.
 */
function buildHunterCall(paths, hunterConfig, callHunter) {
  const guardError = hunterGuardError(hunterConfig);
  return async (messages, { maxTokens }) => {
    if (guardError) throw new Error(guardError);
    if (callHunter) return callHunter(messages, { maxTokens });
    if (hunterConfig.preset === DETECTOR_PRESET) {
      return callDetectorPresetWithUsage(hunterConfig, messages, {
        maxTokens, timeoutMs: hunterConfig.timeoutMs ?? 120_000,
      });
    }
    const env = buildSanitizedEnv();
    for (const key of hunterConfig.envAllowlist ?? []) {
      if (typeof process.env[key] === 'string') env[key] = process.env[key];
    }
    const stdout = await runCommand(hunterConfig.command, {
      model: hunterConfig.model, robotModel: hunterConfig.robotModel, maxTokens, messages,
    }, { timeoutMs: hunterConfig.timeoutMs ?? 120_000, cwd: paths.root, env });
    return hunterContent(stdout);
  };
}

function hunterDemandLedger(result, hunterConfig) {
  const warnings = detectorWarnings(hunterConfig);
  return {
    ...result.ledger, model: hunterConfig.model ?? null,
    ...(warnings.length ? { warnings } : {}),
    summary: summarizeHunterLedger(result),
  };
}

/** @param {{ paths: any, demand: string, knownPaths?: string[], config?: any, callHunter?: any }} options */
export async function runHunterForDemand({ paths, demand, knownPaths = [], config = undefined, callHunter = undefined }) {
  /** @type {any} */
  let hunterConfig = config;
  if (hunterConfig === undefined) {
    try { hunterConfig = loadProjectConfig(paths.root).ambiguityHunter; }
    catch (err) { hunterConfig = { enabled: true, error: String(err instanceof Error ? err.message : err) }; }
  }
  if (!hunterConfig?.enabled && !hunterConfig?.error) return { status: 'off', questions: [], ledger: null };
  const draft = buildContractDraft(demand, knownPaths);
  const call = buildHunterCall(paths, hunterConfig, callHunter);
  const result = await evaluateAmbiguity({
    demand, draft: draft.fields, callHunter: call, maxQuestions: hunterConfig.maxQuestions ?? 2,
  });
  const ledger = hunterDemandLedger(result, hunterConfig);
  await writeFileAtomicSafe(resolve(paths.runtimeDir, 'hunter-ledger.json'),
    `${JSON.stringify({ ...ledger, draftDigest: draft.digest, demandDigest: demandDigest(demand) }, null, 2)}\n`,
    { repositoryRoot: paths.root });
  await persistHunterQuestions(paths, result, ledger, demand);
  return { ...result, ledger };
}

async function persistHunterQuestions(paths, result, ledger, demand) {
  const existing = readExistingQuestions(paths);
  if (existing?.answers && existing.demandDigest === demandDigest(demand)) return;
  const state = result.status === 'asked' ? hunterQuestionsToState({ ...result, ledger }, demand) : null;
  if (state?.questions.length > 0) {
    await writeFileAtomicSafe(resolve(paths.runtimeDir, 'questions.json'),
      `${JSON.stringify(state, null, 2)}\n`, { repositoryRoot: paths.root });
  } else if (existing?.source === 'ambiguity_hunter' && !existing.answers) {
    removeSafePath(resolve(paths.runtimeDir, 'questions.json'), { repositoryRoot: paths.root, throwOnUnsafe: false });
  }
}

// Probe em subprocesso: código autorizado nunca executa no processo do CLI
// (loop infinito/process.exit/efeitos ficam contidos, timeout mata o grupo).
const PROBE_RUNNER = `
import { isDeepStrictEqual } from 'node:util';
let input = '';
process.stdin.on('data', (d) => { input += d; }).on('end', async () => {
  const { fileUrl, cases } = JSON.parse(input);
  const failures = [];
  let mod;
  try { mod = await import(fileUrl); }
  catch (err) { console.log(JSON.stringify({ total: cases.length, passed: 0, failures: [{ name: 'load', error: String(err.message || err) }] })); return; }
  for (const c of cases) {
    try {
      const name = (typeof c.call === 'string' && c.call.trim()) ? c.call.trim() : 'default';
      const fn = name === 'default' ? mod.default : mod[name];
      if (typeof fn !== 'function') throw new Error('export ' + name + ' is not a function');
      const got = await fn(...(c.args ?? []));
      if (!isDeepStrictEqual(got, c.expect)) failures.push({ name: c.name, expected: c.expect, got });
    } catch (err) { failures.push({ name: c.name, error: String(err.message || err) }); }
  }
  console.log(JSON.stringify({ total: cases.length, passed: cases.length - failures.length, failures }));
});
`;

async function runProbeSubprocess(paths, clean, cases) {
  const stdout = await runCommand(
    [process.execPath, '--input-type=module', '-e', PROBE_RUNNER],
    { fileUrl: pathToFileURL(resolve(paths.root, clean)).href, cases },
    { timeoutMs: PROBE_TIMEOUT_MS, cwd: paths.root, env: buildSanitizedEnv() },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

function syntaxOnlyOutcome(code) {
  const balance = delimiterBalance(code);
  const syntax = code.trim() ? checkSyntax(code) : { ok: true, line: null, message: null };
  // Truncamento só barra com sintaxe também quebrada: delimitador sozinho
  // rejeitava regex literal válido (/}/) — código bom não cai por sinal.
  const truncated = !syntax.ok && code.trim().length > 0 && !balance.balanced;
  const ledger = {
    finishReason: null, truncated, unclosedDelimiters: balance.unclosed,
    syntax, probe: null, gate: 'syntax-probe', modelTurns: 0,
  };
  ledger.summary = summarizeGateLedger(ledger);
  if (truncated) return { ok: false, code: 'CODE_TRUNCATED', repair: { action: 'resend-complete-code', reason: `${balance.unclosed} unclosed delimiter(s) e sintaxe quebrada: output appears cut`, syntax }, ledger };
  if (!syntax.ok) return { ok: false, code: 'SYNTAX_ERROR', repair: { action: 'fix-syntax', line: syntax.line, reason: syntax.message }, ledger };
  return { ok: true, code: 'CLOSE_OK', repair: null, ledger };
}

async function probeOutcome(paths, clean, code, cases) {
  const base = syntaxOnlyOutcome(code);
  if (!base.ok) return base;
  let probe;
  try { probe = await runProbeSubprocess(paths, clean, cases); }
  catch (err) {
    probe = { total: cases.length, passed: 0, failures: [{ name: 'probe-runner', error: String(err instanceof Error ? err.message : err).slice(0, 300) }] };
  }
  const ledger = { ...base.ledger, probe, summary: '' };
  ledger.summary = summarizeGateLedger(ledger);
  if (probe.failures.length > 0) {
    return { ok: false, code: 'PROBE_FAILED', repair: { action: 'fix-probe-failures', failures: probe.failures }, ledger };
  }
  return { ok: true, code: 'CLOSE_OK', repair: null, ledger };
}

function gateFailure(clean, outcome, files, skipped) {
  return {
    ok: false, code: outcome.code, path: clean,
    errors: [`${clean}: ${outcome.repair?.reason ?? outcome.repair?.failures?.[0]?.name ?? outcome.code}`],
    repair: outcome.repair, files, skipped, ledger: outcome.ledger,
  };
}

function unreadableOutcome(clean, status) {
  const ledger = { gate: 'syntax-probe', truncated: false, syntax: { ok: false }, probe: null, modelTurns: 0 };
  ledger.summary = summarizeGateLedger(ledger);
  return {
    ok: false, code: 'GATE_UNREADABLE',
    repair: { action: 'fix-file', reason: `gate não conseguiu ler ${clean} (${status}); symlink/tamanho/UTF-8` },
    ledger,
  };
}

async function gateOneFile(paths, clean, { cases, executeProbe, skipped }) {
  const read = readSafeUtf8Text(resolve(paths.root, clean), { repositoryRoot: paths.root });
  if (read.status === 'MISSING') { skipped.push({ path: clean, reason: 'missing' }); return null; }
  if (read.status !== 'OK' || typeof read.text !== 'string') return unreadableOutcome(clean, read.status);
  if (cases.length > 0 && executeProbe) return probeOutcome(paths, clean, read.text, cases);
  if (cases.length > 0) skipped.push({ path: clean, reason: 'probe-requires-seal' });
  return syntaxOnlyOutcome(read.text);
}

function resolveProbeConfig(paths, config) {
  if (config !== undefined) return config;
  try { const cfg = loadProjectConfig(paths.root); return { ...(cfg.syntaxProbe ?? {}), astLanguages: cfg.astLanguages }; }
  catch (err) { return { enabled: true, cases: [], error: String(err instanceof Error ? err.message : err) }; }
}

/**
 * Gate no close. `executeProbe` só com selo válido (quem chama decide):
 * sem selo, sintaxe roda e probe é reportado como pulado, nunca executado.
 * Arquivo autorizado ilegível/não-JS aparece em skipped, não some mudo.
 */
function groupCasesByFile(cases) {
  const byFile = new Map();
  for (const c of cases) {
    if (!byFile.has(c.file)) byFile.set(c.file, []);
    byFile.get(c.file).push(c);
  }
  return byFile;
}

function probeConfigFailure(code, errors, extra = {}) {
  return {
    ok: false, code, errors, files: [], skipped: [],
    unmatchedCases: extra.unmatchedCases ?? [], configError: extra.configError ?? null, ledger: null,
  };
}

function syntaxGateSkipReason(clean, probeConfig) {
  if (!JS_FILE_RE.test(clean)) return 'not-js-syntax-gate';
  if (Array.isArray(probeConfig?.astLanguages) && !probeConfig.astLanguages.includes('typescript')) return 'ast_language_not_selected';
  return null;
}

function syntaxProbeEarlyResult(probeConfig, authorizedPaths) {
  if (probeConfig?.enabled === false) return { ok: true, code: 'GATE_OFF', files: [], skipped: [], ledger: null };
  if (probeConfig?.error) {
    return probeConfigFailure('PROBE_CONFIG_INVALID', [
      `syntaxProbe inválido: ${probeConfig.error}. Corrija .harness/config/project.json; o close não segue só com checagem de sintaxe.`,
    ], { configError: probeConfig.error });
  }
  const casesByFile = groupCasesByFile(probeConfig?.cases ?? []);
  const authorized = new Set(authorizedPaths.map((p) => String(p).replace(/:novo$/u, '')));
  const unmatchedCases = [...casesByFile.keys()].filter((f) => !authorized.has(f));
  if (unmatchedCases.length === 0) return null;
  return probeConfigFailure('PROBE_CASE_UNMATCHED', [
    `syntaxProbe declara casos para arquivo(s) fora do contrato: ${unmatchedCases.join(', ')}`,
  ], { unmatchedCases });
}

async function appendSyntaxGateFile({ paths, clean, casesByFile, executeProbe, skipped, files }) {
  const outcome = await gateOneFile(paths, clean, { cases: casesByFile.get(clean) ?? [], executeProbe, skipped });
  if (!outcome) return null;
  files.push({ path: clean, ok: outcome.ok, code: outcome.code, repair: outcome.repair ?? null, ledger: outcome.ledger });
  return outcome.ok ? null : gateFailure(clean, outcome, files, skipped);
}

/** @param {{ paths: any, authorizedPaths?: string[], config?: any, executeProbe?: boolean }} options */
export async function runSyntaxProbeGate({ paths, authorizedPaths = [], config = undefined, executeProbe = false }) {
  const probeConfig = resolveProbeConfig(paths, config);
  const early = syntaxProbeEarlyResult(probeConfig, authorizedPaths);
  if (early) return early;
  const casesByFile = groupCasesByFile(probeConfig?.cases ?? []);
  const files = [];
  const skipped = [];
  for (const relPath of authorizedPaths) {
    const clean = String(relPath).replace(/:novo$/u, '');
    const skipReason = syntaxGateSkipReason(clean, probeConfig);
    if (skipReason) { skipped.push({ path: clean, reason: skipReason }); continue; }
    const failure = await appendSyntaxGateFile({ paths, clean, casesByFile, executeProbe, skipped, files });
    if (failure) return failure;
  }
  return {
    ok: true, code: 'CLOSE_OK', files, skipped,
    unmatchedCases: [],
    configError: null, ledger: files.at(-1)?.ledger ?? null,
  };
}
