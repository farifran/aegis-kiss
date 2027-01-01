import process from 'node:process';
import { aegisCommand } from './command_name.mjs';

export function printHelp() {
  process.stdout.write([
    'Aegis KISS — Assistente Local para IDE (0 tokens no Discovery e na Verificação):',
    `  ${aegisCommand} brief "<demanda>"             Gera .harness/runtime/brief.md compacto sobre src/`,
    `  ${aegisCommand} brief --issue [id|arquivo]    Captura issue (gh ou arquivo) e gera brief.md`,
    `  ${aegisCommand} "<demanda com espaços>"      Atalho para brief (palavra única desconhecida é erro de comando; use brief)`,
    `  ${aegisCommand} --issue [id|arquivo]          Atalho direto para ${aegisCommand} brief --issue [ref]`,
    `  ${aegisCommand} verify-contract [caminho]     Valida caminhos, fronteira e AC-*; selo exige carimbo S4.1`,
    `  ${aegisCommand} apply [decision.json] [--json] Padrão: Decision JSON -> contract.json (fonte) + contract.md renderizado`,
    `  ${aegisCommand} next [--json]                  Projeta próximo passo legal (model_input/human_seal/done) do trust_state`,
    `  ${aegisCommand} observe                        Envelope caixa-preta JSON: estado + única ação legal + schema`,
    `  ${aegisCommand} act                            Executa a ação legal; stdin JSON {action, revision, payload}`,
    `  ${aegisCommand} install-mcp [--dry-run|--yes] [--ide opencode|codex|antigravity|all] [--uninstall]  Detecta a IDE e configura o MCP aegis (backup, idempotente)`,
    `  ${aegisCommand} record-review PASS|SKIP|FAIL [--stage S4.1|S4.2] [--reviewer id --review-digest sha256] [--json]  Carimbo S4.1/S4.2`,
    `  ${aegisCommand} check [opções]                Valida fronteira, escopo, diff-guard, tsc, eslint, static_checks e testes`,
    `  ${aegisCommand} verify-staged [--json]        Confere se o index staged é exatamente o último check aprovado`,
    `  ${aegisCommand} close [--json]                Stage dos autorizados + check + gate staged/S4.2 num comando`,
    `  ${aegisCommand} handoff [--context-bytes N] [--threshold N] [--json]  Handoff só se contexto grande; senão mesma sessão`,
    `  ${aegisCommand} pre-commit [--json]           Gate seguro para .git/hooks/pre-commit (libera sem contrato ativo)`,
    `  ${aegisCommand} report [--json|--markdown|--explain] Resumo auditável pós-commit / Review Packet / árvore --explain`,
    `  ${aegisCommand} guard-path <caminho>          Retorna exit 0 só se a IA puder editar o caminho (hooks de IDE)`,
    `  ${aegisCommand} status [--audit] [--explain]  Exibe estado derivado + confiança/diagnósticos (ou árvore --explain)`,
    `  ${aegisCommand} doctor [--json]               Diagnostica saúde do ambiente, adaptadores e hooks (0 tokens)`,
    `  ${aegisCommand} init [opções]                 Inspeciona o repo (0 tokens) e gera project.json + ARCHITECTURE.md`,
    `  ${aegisCommand} --version                     Versão + commit do build`,
    `  ${aegisCommand} view [--out <arquivo.html>|-] HTML estático somente-leitura de contrato/estado/evidência (padrão: .harness/runtime/viewer.html; --out - imprime)`,
    `  ${aegisCommand} sweep --demand <arquivo.json> Varredura genérica: detector + passe determinístico opcional + robô + prova`,
    `  ${aegisCommand} clean                         Limpa .harness/runtime/ (preserva src/ e .harness/config/)`,
    `  ${aegisCommand} help                          Exibe esta ajuda`,
    '',
    'Opções de brief:',
    '  --json                                Também imprime o JSON estruturado do brief no stdout',
    '  --files src/a.ts,src/b.ts             Prioriza caminhos específicos no Discovery',
    '',
    'Opções de init:',
    '  --project-root <dir>                  Subdiretório do produto (ex.: src/app)',
    '  --dry-run                             Apenas exibe o plano e rascunho sem gravar arquivos',
    '  --yes                                 Confirma gravação (sem --yes, init só mostra o preview e sai)',
    '  --answers <arquivo.json>              Respostas às questions do --dry-run --json (ask-questions da IDE)',
    '  --ide <nome[,nome]>                   Ambiente(s) (muse|opencode|codex|antigravity|claude|cursor|other:nome|none); padrão: detectar/perguntar no TTY',
    '  --force                               Sobrescreve project.json/ARCHITECTURE.md; adaptador é mesclado ou substituído com backup',
    '  --git-hook                            Instala pre-commit seguro (aegis pre-commit) se ainda não existir',
    '  --no-audit                            Pula a auditoria somente-leitura ao final do init --yes',
    '  --no-mcp                              Não configura MCP (padrão: só a IDE detectada neste projeto ou declarada em --ide; sem IDE, nada global é escrito)',
    '  --detector <modelo>                   Liga o Detector (preset OpenAI-compatível); exige --robot diferente',
    '  --robot <modelo>                      Modelo de IA que implementa (Detector nunca é o mesmo)',
    '  --detector-base-url <url>             Base OpenAI-compatível (padrão https://api.openai.com/v1)',
    '  --detector-api-key-env <NOME>         NOME da env da chave (valor nunca é gravado; padrão OPENAI_API_KEY)',
    '  --max-questions <1-3>                 Teto de perguntas do Detector (padrão 2; 3 = demanda complexa)',
    '  --detector-trains                     Declara que o Detector treina com requisições (aviso: só demanda não sensível)',
    '  --no-detector                         Detector desligado explicitamente (padrão sem --detector)',
    '  --json                                Imprime plano/resultado em JSON',
    '',
    'Opções de verify-contract:',
    '  --dry-run                             Valida o rascunho sem gravar nem apagar contract-verified.json',
    '  --json                                Imprime resultado estruturado em JSON no stdout (mantém exit 0/1)',
    '',
    'Opções de check / guard-path:',
    '  --json                                Imprime resultado estruturado em JSON no stdout (mantém exit 0/1)',
    '  --allow src/a.ts src/b.ts             Modo rápido (bug trivial) sem exigir contrato (espaço, vírgula ou repetição)',
    '  --allow-outside arquivo               Exceção humana explícita fora de src/ (somente no check)',
    '  --skip-diff                           Pula checagem de escopo git e diff-guard no check',
    '  --targeted                            Só testes afetados pelo diff; declara pulados e não grava carimbo',
    '  --ci --base <ref>                     Modo CI stateless sobre merge-base(<ref>, HEAD)..HEAD (sem .harness/runtime/)',
    '  --warn-only                           Modo observação: preserva ok: false no JSON mas retorna exit 0 em falhas de gate',
    '  --receipt <arquivo.json>              Valida recibo de report --json contra HEAD e ARCHITECTURE.md (com --ci)',
  ].join('\n') + '\n');
}

export function printCheckHelp() {
  process.stdout.write([
    `Uso: ${aegisCommand} check [--json] [--skip-diff] [--targeted] [--allow <arquivos>] [--allow-outside <arquivos>] [--ci --base <ref> [--warn-only] [--receipt <arquivo>]]`,
    '  --allow src/a.ts src/b.ts   Modo rápido sem contrato (espaço, vírgula ou repetição da flag)',
    '  --allow-outside arquivo     Exceção humana explícita fora de src/',
    '  --skip-diff                 Pula checagem de escopo git e diff-guard',
    '  --targeted                  Só testes afetados pelo diff (declara pulados; não grava carimbo)',
    '  --ci --base <ref>           Modo CI stateless sobre merge-base(<ref>, HEAD)..HEAD (sem .harness/runtime/)',
    '  --warn-only                 Modo observação: preserva ok: false no JSON mas retorna exit 0 em falhas de gate',
    '  --receipt <arquivo.json>    Valida recibo de report --json contra HEAD e ARCHITECTURE.md (com --ci)',
    '  --json                      Resultado estruturado em JSON',
  ].join('\n') + '\n');
}


// Flags com valor aceitam `--flag valor` e `--flag=valor`; `--` encerra as
// flags (o resto é posicional, mesmo começando com `--`).
const valueFlags = new Set([
  '--files', '--reviewer', '--review-digest', '--stage', '--base', '--receipt',
  '--allow', '--allow-outside', '--answers', '--ide', '--project-root',
  '--context-bytes', '--threshold', '--home', '--out',
  '--detector', '--robot', '--detector-base-url', '--detector-api-key-env', '--max-questions',
]);

export function expandFlagEquals(args) {
  const expanded = [];
  let positionalOnly = false;
  for (const arg of args) {
    if (positionalOnly) { expanded.push(arg); continue; }
    if (arg === '--') { positionalOnly = true; expanded.push(arg); continue; }
    const eq = typeof arg === 'string' && arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (eq > 2 && valueFlags.has(arg.slice(0, eq))) {
      const flag = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      if (!value) throw new Error(`missing_argument_for:${flag}`);
      expanded.push(flag, value);
    } else {
      expanded.push(arg);
    }
  }
  return expanded;
}

function splitAtTerminator(rawArgs) {
  const expanded = expandFlagEquals(rawArgs);
  const idx = expanded.indexOf('--');
  if (idx < 0) return { args: expanded, positionalArgs: [] };
  return { args: expanded.slice(0, idx), positionalArgs: expanded.slice(idx + 1) };
}

function rejectPositionalArgs(positionalArgs) {
  if (positionalArgs.length > 0) throw new Error(`unknown_argument:${positionalArgs[0]}`);
}

export function parseBriefArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let useIssue = false;
  let emitJson = false;
  const explicitFiles = [];
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--issue') {
      useIssue = true;
    } else if (arg === '--json') {
      emitJson = true;
    } else if (arg === '--files') {
      const next = args[i + 1];
      if (!next) throw new Error('missing_files_argument');
      explicitFiles.push(...next.split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown_flag:${arg}`);
    } else {
      positional.push(arg);
    }
  }
  positional.push(...positionalArgs);
  return { useIssue, emitJson, explicitFiles, positional };
}

export function parseVerifyContractArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let dryRun = false;
  let emitJson = false;
  let rawPath = null;
  for (const arg of args) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      emitJson = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown_flag:${arg}`);
    } else if (!rawPath) {
      rawPath = arg;
    } else {
      throw new Error('invalid_verify_contract_arity');
    }
  }
  for (const arg of positionalArgs) {
    if (!rawPath) rawPath = arg;
    else throw new Error('invalid_verify_contract_arity');
  }
  return { dryRun, emitJson, rawPath };
}

const VALID_REVIEW_STAGES = new Set(['S4.1', 'S4.2']);

function consumeRecordReviewOption(args, idx, state) {
  const arg = args[idx];
  if (arg === '--json') {
    state.emitJson = true;
    return 0;
  }
  if (arg !== '--reviewer' && arg !== '--review-digest' && arg !== '--stage') {
    throw new Error(`unknown_flag:${arg}`);
  }
  const next = args[idx + 1];
  if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
  if (arg === '--reviewer') state.reviewerId = next;
  else if (arg === '--review-digest') state.reviewDigest = next;
  else if (!VALID_REVIEW_STAGES.has(next)) throw new Error(`invalid_review_stage:${next}`);
  else state.stage = next;
  return 1;
}

export function parseRecordReviewArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let verdict = null;
  let reviewerId = null;
  let reviewDigest = null;
  const state = {
    reviewerId,
    reviewDigest,
    stage: /** @type {'S4.1' | 'S4.2'} */ ('S4.1'),
    emitJson: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      i += consumeRecordReviewOption(args, i, state);
    } else if (verdict !== null) {
      throw new Error(`invalid_record_review_arity — uso: ${aegisCommand} record-review PASS|SKIP|FAIL`);
    } else {
      verdict = arg;
    }
  }
  for (const arg of positionalArgs) {
    if (verdict !== null) throw new Error(`invalid_record_review_arity — uso: ${aegisCommand} record-review PASS|SKIP|FAIL`);
    verdict = arg;
  }
  if (verdict !== 'PASS' && verdict !== 'SKIP' && verdict !== 'FAIL') {
    throw new Error(`invalid_review_verdict — uso: ${aegisCommand} record-review PASS|SKIP|FAIL`);
  }
  return {
    verdict: /** @type {'PASS' | 'SKIP' | 'FAIL'} */ (verdict),
    reviewerId: state.reviewerId,
    reviewDigest: state.reviewDigest,
    stage: state.stage,
    emitJson: state.emitJson,
  };
}

function readRequiredCheckValue(args, idx, flag, { rejectLeadingDash = true, dashErrorPrefix = 'missing_argument_for' } = {}) {
  const next = args[idx + 1];
  if (!next) throw new Error(`missing_argument_for:${flag}`);
  if (rejectLeadingDash && next.startsWith('-')) throw new Error(`${dashErrorPrefix}:${flag}`);
  return next;
}

function validateCiFlagCombinations({ ci, baseRef, receiptPath, ciConflict }) {
  if (ci && !baseRef) throw new Error('missing_required_flag:--base');
  if (!ci && baseRef !== null) throw new Error('flag_requires_ci:--base');
  if (!ci && receiptPath !== null) throw new Error('flag_requires_ci:--receipt');
  if (ci && ciConflict) throw new Error('incompatible_flags:--ci');
}

function validateCheckFlagCombinations({
  ci, baseRef, receiptPath, skipDiff, targeted, allowPaths, allowOutsidePaths,
}) {
  const ciConflict = skipDiff || targeted || allowPaths.length > 0 || allowOutsidePaths.length > 0;
  validateCiFlagCombinations({ ci, baseRef, receiptPath, ciConflict });
  if (targeted && (skipDiff || allowPaths.length > 0)) {
    throw new Error(`incompatible_flags:--targeted,${skipDiff ? '--skip-diff' : '--allow'}`);
  }
}

function consumeMultiValueArg(args, idx, flag, target) {
  let consumed = 0;
  while (args[idx + 1 + consumed] && args[idx + 1 + consumed] !== '--' && !args[idx + 1 + consumed].startsWith('-')) {
    target.push(...args[idx + 1 + consumed].split(',').map((s) => s.trim()).filter(Boolean));
    consumed += 1;
  }
  if (consumed === 0) throw new Error(`missing_argument_for:${flag}`);
  return consumed;
}

export function parseCheckArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  const flags = { skipDiff: false, targeted: false, emitJson: false, ci: false, warnOnly: false };
  const flagMap = {
    '--skip-diff': 'skipDiff',
    '--targeted': 'targeted',
    '--json': 'emitJson',
    '--ci': 'ci',
    '--warn-only': 'warnOnly',
  };
  let baseRef = null;
  let receiptPath = null;
  const allowPaths = [];
  const allowOutsidePaths = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (flagMap[arg]) {
      flags[flagMap[arg]] = true;
    } else if (arg === '--base') {
      baseRef = readRequiredCheckValue(args, i, '--base', { dashErrorPrefix: 'invalid_base_ref' });
      i += 1;
    } else if (arg === '--receipt') {
      receiptPath = readRequiredCheckValue(args, i, '--receipt');
      i += 1;
    } else if ((arg === '--allow' || arg === '--allow-outside')) {
      i += consumeMultiValueArg(args, i, arg, arg === '--allow' ? allowPaths : allowOutsidePaths);
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  validateCheckFlagCombinations({
    ci: flags.ci, baseRef, receiptPath, skipDiff: flags.skipDiff, targeted: flags.targeted, allowPaths, allowOutsidePaths,
  });
  rejectPositionalArgs(positionalArgs);
  return { ...flags, baseRef, receiptPath, allowPaths, allowOutsidePaths };
}

export function parseReportArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let emitJson = false;
  let markdown = false;
  let explain = false;
  for (const arg of args) {
    if (arg === '--json') emitJson = true;
    else if (arg === '--markdown') markdown = true;
    else if (arg === '--explain') explain = true;
    else throw new Error(`unknown_argument:${arg}`);
  }
  const active = [emitJson && '--json', markdown && '--markdown', explain && '--explain'].filter(Boolean);
  if (active.length > 1) throw new Error(`incompatible_flags:${active.join(',')}`);
  rejectPositionalArgs(positionalArgs);
  return { emitJson, markdown, explain };
}

export function parseGuardPathArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  const allowPaths = [];
  let targetPath = null;
  let emitJson = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      emitJson = true;
    } else if (arg === '--allow') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error('missing_argument_for:--allow');
      allowPaths.push(...next.split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown_flag:${arg}`);
    } else if (!targetPath) {
      targetPath = arg;
    } else {
      throw new Error(`unexpected_argument:${arg}`);
    }
  }
  for (const arg of positionalArgs) {
    if (!targetPath) targetPath = arg;
    else throw new Error(`unexpected_argument:${arg}`);
  }
  if (!targetPath) throw new Error('missing_target_path');
  return { allowPaths, targetPath, emitJson };
}

export function parseStatusArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let runAudit = false;
  let explain = false;
  for (const arg of args) {
    if (arg === '--audit') runAudit = true;
    else if (arg === '--explain') explain = true;
    else throw new Error(`unknown_flag:${arg}`);
  }
  rejectPositionalArgs(positionalArgs);
  if (runAudit && explain) throw new Error('incompatible_flags:--audit,--explain');
  return { runAudit, explain };
}

export function parseJsonOnlyArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let emitJson = false;
  for (const arg of args) {
    if (arg === '--json') emitJson = true;
    else throw new Error(`unknown_argument:${arg}`);
  }
  rejectPositionalArgs(positionalArgs);
  return { emitJson };
}

export function parseApplyArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let emitJson = false;
  let rawPath = null;
  for (const arg of args) {
    if (arg === '--json') emitJson = true;
    else if (arg.startsWith('--')) throw new Error(`unknown_flag:${arg}`);
    else if (!rawPath) rawPath = arg;
    else throw new Error('invalid_apply_arity');
  }
  for (const arg of positionalArgs) {
    if (!rawPath) rawPath = arg;
    else throw new Error('invalid_apply_arity');
  }
  return { emitJson, rawPath };
}


function validateInitFlagCombinations(flags, explicitIde, detector) {
  if (flags.dryRun && flags.yes) throw new Error('incompatible_flags:--dry-run,--yes');
  if (flags.noMcp && String(explicitIde ?? '').split(',').some((x) => ['opencode', 'codex', 'antigravity'].includes(x.trim()))) {
    throw new Error('incompatible_flags:--no-mcp,--ide');
  }
  if (detector.noDetector && detector.model) throw new Error('incompatible_flags:--no-detector,--detector');
  if (detector.model && !detector.robotModel) throw new Error('missing_required_flag:--robot');
  if (!detector.model && detectorFlagsWithoutModel(detector)) {
    throw new Error('flag_requires_detector:--detector');
  }
}

function detectorFlagsWithoutModel(detector) {
  return Boolean(detector.robotModel || detector.baseUrl || detector.apiKeyEnv
    || detector.maxQuestions !== null || detector.trainsOnRequests);
}

function initPathKey(arg) {
  if (arg === '--answers') return 'answers';
  if (arg === '--ide') return 'ide';
  return 'project';
}

function consumeDetectorArg(args, i, ctx) {
  const arg = args[i];
  if (arg === '--no-detector') { ctx.detector.noDetector = true; return 0; }
  if (arg === '--detector-trains') { ctx.detector.trainsOnRequests = true; return 0; }
  if (arg === '--max-questions') {
    const next = args[i + 1];
    if (!next || !/^[1-3]$/u.test(next)) throw new Error('invalid_argument_for:--max-questions');
    ctx.detector.maxQuestions = Number(next);
    return 1;
  }
  if (!ctx.detectorValueFlag[arg]) return null;
  const next = args[i + 1];
  if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
  ctx.detector[ctx.detectorValueFlag[arg]] = next;
  return 1;
}

function consumeInitArg(args, i, ctx) {
  const arg = args[i];
  if (ctx.flagByArg[arg]) { ctx.flags[ctx.flagByArg[arg]] = true; return 0; }
  const detectorConsumed = consumeDetectorArg(args, i, ctx);
  if (detectorConsumed !== null) return detectorConsumed;
  if (arg === '--answers' || arg === '--ide' || arg === '--project-root') {
    const next = args[i + 1];
    if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
    ctx.setPath(initPathKey(arg), next);
    return 1;
  }
  throw new Error(`unknown_argument:${arg}`);
}

export function parseInitArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let explicitProjectRoot = null;
  let answersPath = null;
  let explicitIde = null;
  const flags = { dryRun: false, yes: false, force: false, emitJson: false, gitHook: false, noAudit: false, noMcp: false };
  const flagByArg = {
    '--dry-run': 'dryRun',
    '--git-hook': 'gitHook',
    '--yes': 'yes',
    '-y': 'yes',
    '--force': 'force',
    '--json': 'emitJson',
    '--no-audit': 'noAudit',
    '--no-mcp': 'noMcp',
  };
  /** @type {{ model: string | null, robotModel: string | null, baseUrl: string | null, apiKeyEnv: string | null, maxQuestions: number | null, trainsOnRequests: boolean, noDetector: boolean }} */
  const detector = {
    model: null, robotModel: null, baseUrl: null, apiKeyEnv: null,
    maxQuestions: null, trainsOnRequests: false, noDetector: false,
  };
  const detectorValueFlag = {
    '--detector': 'model', '--robot': 'robotModel',
    '--detector-base-url': 'baseUrl', '--detector-api-key-env': 'apiKeyEnv',
  };

  for (let i = 0; i < args.length; i += 1) {
    i += consumeInitArg(args, i, { flags, flagByArg, detector, detectorValueFlag, setPath: (key, value) => {
      if (key === 'answers') answersPath = value;
      else if (key === 'ide') explicitIde = value;
      else explicitProjectRoot = value;
    } });
  }
  rejectPositionalArgs(positionalArgs);
  validateInitFlagCombinations(flags, explicitIde, detector);
  return { explicitProjectRoot, ...flags, answersPath, explicitIde, detector };
}


export function parseHandoffArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let emitJson = false;
  let contextBytes = null;
  let thresholdBytes = 120_000;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      emitJson = true;
    } else if ((arg === '--context-bytes' || arg === '--threshold')) {
      const next = args[i + 1];
      if (!next || !/^\d+$/u.test(next)) throw new Error(`missing_argument_for:${arg}`);
      const value = Number.parseInt(next, 10);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid_argument_for:${arg}`);
      if (arg === '--context-bytes') contextBytes = value;
      else thresholdBytes = value;
      i += 1;
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  rejectPositionalArgs(positionalArgs);
  return { emitJson, contextBytes, thresholdBytes };
}

export function parseViewArgs(rawArgs) {
  const { args, positionalArgs } = splitAtTerminator(rawArgs);
  let outPath = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg !== '--out') throw new Error(`unknown_argument:${arg}`);
    const next = args[i + 1];
    if (!next) throw new Error('missing_argument_for:--out');
    if (outPath !== null) throw new Error('duplicate_flag:--out');
    outPath = next;
    i += 1;
  }
  rejectPositionalArgs(positionalArgs);
  return { outPath };
}
