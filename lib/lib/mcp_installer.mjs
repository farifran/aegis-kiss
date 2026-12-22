import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { TextDecoder } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { expandFlagEquals } from './cli_args.mjs';

export const MCP_IDES = ['opencode', 'codex', 'antigravity'];

const NPX_COMMAND = ['npx', '-y', '-p', '@farifran/aegis', 'aegis-mcp'];

// Comando do servidor: instalação local durável aponta para o bin desta
// cópia; caminho efêmero de cache npx usa o pacote publicado.
/** @param {{ packageRoot?: string, forceNpx?: boolean }} [options] */
export function resolveMcpCommand({ packageRoot, forceNpx = false } = {}) {
  const root = packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const bin = join(root, 'bin', 'aegis_mcp.mjs');
  if (forceNpx || root.includes('_npx') || !existsSync(bin)) return [...NPX_COMMAND];
  return [process.execPath, bin];
}

function lexists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function targetFor(ide, { home, projectRoot }) {
  if (ide === 'opencode') {
    const projectFile = join(projectRoot, 'opencode.json');
    const globalDir = join(home, '.config', 'opencode');
    const globalFile = lexists(join(globalDir, 'opencode.jsonc')) && !lexists(join(globalDir, 'opencode.json'))
      ? join(globalDir, 'opencode.jsonc')
      : join(globalDir, 'opencode.json');
    if (lexists(projectFile)) return { ide, format: 'json', container: 'mcp', path: projectFile, detected: true };
    const detected = existsSync(dirname(globalFile));
    return { ide, format: 'json', container: 'mcp', path: globalFile, detected };
  }
  if (ide === 'codex') {
    const dir = process.env['CODEX_HOME'] && home === homedir() ? process.env['CODEX_HOME'] : join(home, '.codex');
    return { ide, format: 'toml', path: join(dir, 'config.toml'), detected: existsSync(dir) };
  }
  const dir = join(home, '.gemini', 'antigravity');
  return { ide, format: 'json', container: 'mcpServers', path: join(dir, 'mcp_config.json'), detected: existsSync(dir) };
}

/** @param {{ home?: string | undefined, projectRoot?: string | undefined, ides?: string[] | null }} [options] */
export function detectMcpTargets({ home = process.env['AEGIS_MCP_HOME'] || homedir(), projectRoot = process.cwd(), ides = null } = {}) {
  const wanted = ides ?? MCP_IDES;
  return wanted.map((ide) => targetFor(ide, { home, projectRoot }))
    .filter((target) => ides !== null || target.detected);
}

function entryFor(target, command) {
  if (target.ide === 'opencode') return { type: 'local', command, enabled: true };
  return { command: command[0], args: command.slice(1) };
}

// Leitura de config existente: symlink é recusado (rename o substituiria e o
// alvo real ficaria sem a entrada), não-arquivo e UTF-8 inválido também.
function readMcpConfig(target) {
  let stat;
  try {
    stat = lstatSync(target.path);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { exists: false, text: '', mode: null };
    }
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error(`mcp_config_symlink:${target.path} (resolva o link manualmente)`);
  if (!stat.isFile()) throw new Error(`mcp_config_not_file:${target.path}`);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(target.path));
  } catch {
    throw new Error(`mcp_config_invalid_utf8:${target.path}`);
  }
  return { exists: true, text, mode: stat.mode & 0o7777 };
}

function isPlainConfigObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function planJson(target, command, uninstall) {
  const { exists, text, mode } = readMcpConfig(target);
  let config = {};
  if (text.trim()) {
    try {
      config = JSON.parse(text);
    } catch {
      throw new Error(`mcp_config_invalid_json:${target.path} (JSONC/comentários não são editados; ajuste manual)`);
    }
  }
  if (!isPlainConfigObject(config)) {
    throw new Error(`mcp_config_invalid_json:${target.path}`);
  }
  // Container presente mas não-objeto (string/array/número) é recusado:
  // substituí-lo por {} destruiria config do usuário silenciosamente.
  if (config[target.container] !== undefined && !isPlainConfigObject(config[target.container])) {
    throw new Error(`mcp_config_invalid_container:${target.path}:${target.container}`);
  }
  const container = config[target.container] ?? {};
  const current = container['aegis'];
  const snapshot = { originalText: text, originalMode: mode };
  if (uninstall) {
    if (current === undefined) return { target, action: 'unchanged', exists, ...snapshot };
    const { aegis: _removed, ...rest } = container;
    config[target.container] = rest;
  } else {
    const entry = entryFor(target, command);
    if (JSON.stringify(current) === JSON.stringify(entry)) return { target, action: 'unchanged', exists, ...snapshot };
    container['aegis'] = entry;
    config[target.container] = container;
  }
  return { target, action: exists ? 'update' : 'create', exists, ...snapshot, nextText: `${JSON.stringify(config, null, 2)}\n` };
}

function tomlSectionText(command, preservedLines = []) {
  const args = command.slice(1).map((arg) => JSON.stringify(arg)).join(', ');
  const extra = preservedLines.length > 0 ? `${preservedLines.join('\n')}\n` : '';
  return `[mcp_servers.aegis]\ncommand = ${JSON.stringify(command[0])}\nargs = [${args}]\n${extra}`;
}

function parseTomlSectionHeader(line) {
  const match = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/u);
  if (!match) return null;
  return match[1].split('.').map((part) => part.trim().replace(/^["']|["']$/gu, ''));
}

function isAegisTomlSection(parts) {
  return parts?.[0] === 'mcp_servers' && parts?.[1] === 'aegis' && parts.length === 2;
}

function isAegisTomlSubsection(parts) {
  return parts?.[0] === 'mcp_servers' && parts?.[1] === 'aegis' && parts.length > 2;
}

// Formas TOML que colidiriam com a seção gerada (inline/dotted) são recusadas
// em vez de gerar config duplicada/inválida.
function assertNoInlineAegisToml(lines, target) {
  let section = null;
  for (const line of lines) {
    const header = parseTomlSectionHeader(line);
    if (header) { section = header; continue; }
    const key = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=/u)?.[1];
    if (!key) continue;
    const dotted = key.split('.');
    const inline = (section === null && (key === 'mcp_servers' || dotted[0] === 'mcp_servers'))
      || (section?.length === 1 && section[0] === 'mcp_servers' && dotted[0] === 'aegis');
    if (inline) throw new Error(`mcp_config_unsupported_toml:${target.path} (mcp_servers inline/dotted; ajuste manual)`);
  }
}

function splitTomlSections(text) {
  const lines = text.split('\n');
  /** @type {Array<{ parts: string[] | null, lines: string[] }>} */
  const sections = [{ parts: null, lines: [] }];
  for (const line of lines) {
    const header = parseTomlSectionHeader(line);
    if (header) sections.push({ parts: header, lines: [line] });
    else sections[sections.length - 1]?.lines.push(line);
  }
  return sections;
}

function planTomlUninstall({ target, sections, main, hasSubsections, exists, snapshot }) {
  if (!main && !hasSubsections) return { target, action: 'unchanged', exists, ...snapshot };
  // Uninstall remove a seção e suas subseções (ex.: .env), sem órfãos.
  const rest = sections
    .filter((section) => !isAegisTomlSection(section.parts) && !isAegisTomlSubsection(section.parts))
    .flatMap((section) => section.lines)
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n');
  const nextText = rest.endsWith('\n') || rest === '' ? rest : `${rest}\n`;
  return { target, action: 'update', exists, ...snapshot, nextText };
}

function tomlSeparator(rest) {
  if (!rest.trim() || rest.endsWith('\n\n')) return '';
  return rest.endsWith('\n') ? '\n' : '\n\n';
}

function planTomlInstall({ target, sections, main, command, exists, snapshot }) {
  // Chaves extras da seção atual (timeout, env inline, comentários) são
  // preservadas; só command/args são substituídos.
  const preservedLines = (main?.lines.slice(1) ?? [])
    .filter((line) => line.trim() !== '' && !/^\s*(?:command|args)\s*=/u.test(line));
  const sectionText = tomlSectionText(command, preservedLines);
  const mainText = main ? `${main.lines.join('\n').replace(/\n+$/u, '')}\n` : null;
  if (main && mainText === sectionText) {
    return { target, action: 'unchanged', exists, ...snapshot };
  }
  // Subseções [mcp_servers.aegis.*] ficam intactas no lugar; a seção principal
  // regenerada vai ao fim (TOML permite super-tabela após sub-tabela).
  const rest = sections
    .filter((section) => !isAegisTomlSection(section.parts))
    .flatMap((section) => section.lines)
    .join('\n');
  return {
    target, action: exists ? 'update' : 'create', exists, ...snapshot,
    nextText: `${rest}${tomlSeparator(rest)}${sectionText}`,
  };
}

function planToml(target, command, uninstall) {
  const { exists, text, mode } = readMcpConfig(target);
  const snapshot = { originalText: text, originalMode: mode };
  const sections = splitTomlSections(text);
  assertNoInlineAegisToml(text.split('\n'), target);
  const mainSections = sections.filter((section) => isAegisTomlSection(section.parts));
  if (mainSections.length > 1) {
    throw new Error(`mcp_config_duplicate_section:${target.path}:[mcp_servers.aegis]`);
  }
  const main = mainSections[0] ?? null;
  const hasSubsections = sections.some((section) => isAegisTomlSubsection(section.parts));
  const ctx = { target, sections, main, hasSubsections, command, exists, snapshot };
  return uninstall ? planTomlUninstall(ctx) : planTomlInstall(ctx);
}

/** @param {{ home?: string | undefined, projectRoot?: string | undefined, ides?: string[] | null, uninstall?: boolean, command?: string[] }} [options] */
export function planMcpInstall({ home, projectRoot, ides = null, uninstall = false, command } = {}) {
  const targets = detectMcpTargets({ home, projectRoot, ides });
  const resolvedCommand = command ?? resolveMcpCommand();
  return targets.map((target) => (target.format === 'toml'
    ? planToml(target, resolvedCommand, uninstall)
    : planJson(target, resolvedCommand, uninstall)));
}

function backupPath(path) {
  let suffix = 1;
  let candidate = `${path}.bak-aegis-${suffix}`;
  while (lexists(candidate)) candidate = `${path}.bak-aegis-${++suffix}`;
  return candidate;
}

// Revalida o plano contra o disco: edição entre plano/confirmação e apply
// aborta tudo antes de escrever (nunca sobrescreve mudança interveniente).
function revalidateMcpStep(step) {
  const current = readMcpConfig(step.target);
  if (step.originalText === undefined) return current;
  if (current.exists !== step.exists || current.text !== step.originalText) {
    throw new Error(`mcp_config_changed_since_plan:${step.target.path} (rode install-mcp de novo)`);
  }
  return current;
}

function writeMcpConfigAtomic(step, current) {
  mkdirSync(dirname(step.target.path), { recursive: true });
  let backup = null;
  const mode = current.mode ?? 0o600;
  if (current.exists) {
    backup = backupPath(step.target.path);
    writeFileSync(backup, current.text, { encoding: 'utf8', flag: 'wx', mode });
    chmodSync(backup, mode);
  }
  const tmp = `${step.target.path}.tmp-aegis-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, step.nextText, { encoding: 'utf8', flag: 'wx', mode });
    chmodSync(tmp, mode);
    renameSync(tmp, step.target.path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return backup;
}

export function applyMcpPlan(plan) {
  const validated = plan.map((step) => ({ step, current: revalidateMcpStep(step) }));
  return validated.map(({ step, current }) => {
    if (step.action === 'unchanged') return { ide: step.target.ide, path: step.target.path, action: 'unchanged', backup: null };
    const backup = writeMcpConfigAtomic(step, current);
    return { ide: step.target.ide, path: step.target.path, action: step.action, backup };
  });
}

function validateInstallMcpCombinations(parsed) {
  if (parsed.dryRun && parsed.yes) throw new Error('incompatible_flags:--dry-run,--yes');
  if (parsed.uninstall && parsed.forceNpx) throw new Error('incompatible_flags:--uninstall,--npx');
}

function parseInstallMcpIdes(value) {
  if (!value) throw new Error('install_mcp_missing_value:--ide');
  const ides = value === 'all' ? [...MCP_IDES] : value.split(',').map((ide) => ide.trim());
  for (const ide of ides) {
    if (!MCP_IDES.includes(ide)) throw new Error(`install_mcp_unknown_ide:${ide} (opencode|codex|antigravity|all)`);
  }
  return ides;
}

/** @param {string[]} rawArgs */
export function parseInstallMcpArgs(rawArgs) {
  const expanded = expandFlagEquals(rawArgs);
  const terminator = expanded.indexOf('--');
  const args = terminator < 0 ? expanded : expanded.slice(0, terminator);
  if (terminator >= 0 && expanded.length > terminator + 1) {
    throw new Error(`unknown_argument:${expanded[terminator + 1]}`);
  }
  /** @type {{ dryRun: boolean, yes: boolean, uninstall: boolean, json: boolean, ides: string[] | null, home: string | undefined, forceNpx: boolean }} */
  const parsed = { dryRun: false, yes: false, uninstall: false, json: false, ides: null, home: undefined, forceNpx: false };
  const booleanFlags = {
    '--dry-run': 'dryRun', '--yes': 'yes', '-y': 'yes',
    '--uninstall': 'uninstall', '--remove': 'uninstall',
    '--json': 'json', '--npx': 'forceNpx',
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (Object.hasOwn(booleanFlags, arg)) parsed[booleanFlags[arg]] = true;
    else if (arg === '--ide') parsed.ides = parseInstallMcpIdes(args[++i]);
    else if (arg === '--home') {
      parsed.home = args[++i];
      if (!parsed.home) throw new Error('install_mcp_missing_value:--home');
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  validateInstallMcpCombinations(parsed);
  return parsed;
}

function formatPlan(plan, uninstall) {
  if (plan.length === 0) {
    return '[AEGIS][MCP] nenhuma IDE detectada (OpenCode/Codex/Antigravity). Use --ide <nome> para criar a config no local padrão.\n';
  }
  const verb = uninstall ? 'remover entrada aegis de' : 'configurar aegis em';
  const lines = plan.map((step) => (step.action === 'unchanged'
    ? `- ${step.target.ide}: já ${uninstall ? 'sem entrada' : 'configurado'} (${step.target.path})`
    : `- ${step.target.ide}: ${verb} ${step.target.path} (${step.action === 'create' ? 'criar' : 'atualizar, com backup'})`));
  return `[AEGIS][MCP] plano:\n${lines.join('\n')}\n`;
}

async function confirmInstallMcp(parsed, plan, confirm) {
  if (parsed.yes) return true;
  if (confirm) return confirm(plan);
  if (!(process.stdin.isTTY && process.stdout.isTTY)) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('Aplicar? [s/N] ');
    return ['s', 'sim', 'y', 'yes'].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

/** @param {string[]} args @param {{ projectRoot?: string, confirm?: (plan: any[]) => Promise<boolean> }} [options] */
export async function executeInstallMcpCommand(args, { projectRoot = process.cwd(), confirm } = {}) {
  const parsed = parseInstallMcpArgs(args);
  const plan = planMcpInstall({
    home: parsed.home,
    projectRoot,
    ides: parsed.ides,
    uninstall: parsed.uninstall,
    command: resolveMcpCommand({ forceNpx: parsed.forceNpx }),
  });
  const pending = plan.filter((step) => step.action !== 'unchanged');
  const emit = (payload) => {
    if (parsed.json) process.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  if (!parsed.json) process.stdout.write(formatPlan(plan, parsed.uninstall));
  if (parsed.dryRun || pending.length === 0) {
    emit({ ok: true, dryRun: parsed.dryRun, applied: false, plan: plan.map((s) => ({ ide: s.target.ide, path: s.target.path, action: s.action })) });
    return { applied: false, plan };
  }
  const approved = await confirmInstallMcp(parsed, plan, confirm);
  if (!approved) {
    if (!parsed.json) process.stdout.write('[AEGIS][MCP] nada gravado. Rode com --yes para aplicar sem confirmação.\n');
    emit({ ok: true, dryRun: false, applied: false, reason: 'not_confirmed', plan: plan.map((s) => ({ ide: s.target.ide, path: s.target.path, action: s.action })) });
    return { applied: false, plan };
  }
  const results = applyMcpPlan(plan);
  if (!parsed.json) {
    for (const result of results) {
      process.stdout.write(`[AEGIS][MCP] ${result.ide}: ${result.action} ${result.path}${result.backup ? ` (backup: ${result.backup})` : ''}\n`);
    }
    process.stdout.write('[AEGIS][MCP] reinicie a IDE para carregar as ferramentas aegis_observe/aegis_act.\n');
  }
  emit({ ok: true, dryRun: false, applied: true, results });
  return { applied: true, plan, results };
}
