import process from 'node:process';
import { aegisCommand } from './command_name.mjs';

export function printHelp() {
  process.stdout.write([
    'Aegis KISS — Assistente Local para IDE (0 tokens no Discovery e na Verificação):',
    `  ${aegisCommand} brief "<demanda>"             Gera .harness/runtime/brief.md compacto sobre src/`,
    `  ${aegisCommand} brief --issue [id|arquivo]    Captura issue (gh ou arquivo) e gera brief.md`,
    `  ${aegisCommand} "<demanda>"                   Atalho direto para ${aegisCommand} brief "<demanda>"`,
    `  ${aegisCommand} --issue [id|arquivo]          Atalho direto para ${aegisCommand} brief --issue [ref]`,
    `  ${aegisCommand} verify-contract [caminho]     Valida caminhos, fronteira e AC-*; selo exige carimbo S4.1`,
    `  ${aegisCommand} record-review PASS|SKIP [--reviewer id --review-digest sha256]  Carimbo S4.1 (risco alto exige reviewer)`,
    `  ${aegisCommand} check [opções]                Valida fronteira, escopo, diff-guard, tsc, eslint, static_checks e testes`,
    `  ${aegisCommand} verify-staged [--json]        Confere se o index staged é exatamente o último check aprovado`,
    `  ${aegisCommand} report [--json]               Resumo auditável pós-commit (HEAD + carimbos, sem inventar números)`,
    `  ${aegisCommand} guard-path <caminho>          Retorna exit 0 só se a IA puder editar o caminho (hooks de IDE)`,
    `  ${aegisCommand} status [--audit]              Exibe estado atual + diagnósticos (com --audit, inclui auditoria somente-leitura)`,
    `  ${aegisCommand} init [opções]                 Inspeciona o repo (0 tokens) e gera project.json + ARCHITECTURE.md`,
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
    '  --ide <nome>                          IDE operando (opencode|antigravity|claude|cursor|none); padrão: detectar',
    '  --force                               Sobrescreve project.json e ARCHITECTURE.md existentes',
    '  --git-hook                            Instala pre-commit (verify-staged) se ainda não existir',
    '  --no-audit                            Pula a auditoria somente-leitura ao final do init --yes',
    '  --json                                Imprime plano/resultado em JSON',
    '',
    'Opções de verify-contract:',
    '  --dry-run                             Valida o rascunho sem gravar nem apagar contract-verified.json',
    '  --json                                Imprime resultado estruturado em JSON no stdout (mantém exit 0/1)',
    '',
    'Opções de check / guard-path:',
    '  --json                                Imprime resultado estruturado em JSON no stdout (mantém exit 0/1)',
    '  --allow src/a.ts src/b.ts             Modo rápido (bug trivial) sem exigir contract.md (espaço, vírgula ou repetição)',
    '  --allow-outside arquivo               Exceção humana explícita fora de src/ (somente no check)',
    '  --skip-diff                           Pula checagem de escopo git e diff-guard no check',
    '  --targeted                            Só testes afetados pelo diff; declara pulados e não grava carimbo',
  ].join('\n') + '\n');
}

export function parseBriefArgs(args) {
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
  return { useIssue, emitJson, explicitFiles, positional };
}

export function parseVerifyContractArgs(args) {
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
  return { dryRun, emitJson, rawPath };
}

export function parseRecordReviewArgs(args) {
  let verdict = null;
  let reviewerId = null;
  let reviewDigest = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--reviewer' || arg === '--review-digest') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
      if (arg === '--reviewer') reviewerId = next; else reviewDigest = next;
      i += 1;
    } else if (arg.startsWith('--')) throw new Error(`unknown_flag:${arg}`);
    else if (verdict !== null) throw new Error(`invalid_record_review_arity — uso: ${aegisCommand} record-review PASS|SKIP`);
    else verdict = arg;
  }
  if (verdict !== 'PASS' && verdict !== 'SKIP') throw new Error(`invalid_review_verdict — uso: ${aegisCommand} record-review PASS|SKIP`);
  return { verdict, reviewerId, reviewDigest };
}

export function parseCheckArgs(args) {
  let skipDiff = false;
  let targeted = false;
  let emitJson = false;
  const allowPaths = [];
  const allowOutsidePaths = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--skip-diff') {
      skipDiff = true;
    } else if (arg === '--targeted') {
      targeted = true;
    } else if (arg === '--json') {
      emitJson = true;
    } else if (arg === '--allow' || arg === '--allow-outside') {
      const target = arg === '--allow' ? allowPaths : allowOutsidePaths;
      let consumed = 0;
      while (args[i + 1 + consumed] && !args[i + 1 + consumed].startsWith('-')) {
        target.push(...args[i + 1 + consumed].split(',').map((s) => s.trim()).filter(Boolean));
        consumed += 1;
      }
      if (consumed === 0) throw new Error(`missing_argument_for:${arg}`);
      i += consumed;
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  return { skipDiff, targeted, emitJson, allowPaths, allowOutsidePaths };
}

export function parseGuardPathArgs(args) {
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
  if (!targetPath) throw new Error('missing_target_path');
  return { allowPaths, targetPath, emitJson };
}

export function parseStatusArgs(args) {
  let runAudit = false;
  for (const arg of args) {
    if (arg === '--audit') runAudit = true;
    else throw new Error(`unknown_flag:${arg}`);
  }
  return { runAudit };
}

export function parseInitArgs(args) {
  let explicitProjectRoot = null;
  let answersPath = null;
  let explicitIde = null;
  const flags = { dryRun: false, yes: false, force: false, emitJson: false, gitHook: false, noAudit: false };
  const flagByArg = {
    '--dry-run': 'dryRun',
    '--git-hook': 'gitHook',
    '--yes': 'yes',
    '-y': 'yes',
    '--force': 'force',
    '--json': 'emitJson',
    '--no-audit': 'noAudit',
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (flagByArg[arg]) flags[flagByArg[arg]] = true;
    else if (arg === '--answers' || arg === '--ide' || arg === '--project-root') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`missing_argument_for:${arg}`);
      if (arg === '--answers') answersPath = next;
      else if (arg === '--ide') explicitIde = next;
      else explicitProjectRoot = next;
      i += 1;
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  return { explicitProjectRoot, ...flags, answersPath, explicitIde };
}
