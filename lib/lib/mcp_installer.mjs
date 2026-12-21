import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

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

function targetFor(ide, { home, projectRoot }) {
  if (ide === 'opencode') {
    const projectFile = join(projectRoot, 'opencode.json');
    const globalDir = join(home, '.config', 'opencode');
    const globalFile = existsSync(join(globalDir, 'opencode.jsonc')) && !existsSync(join(globalDir, 'opencode.json'))
      ? join(globalDir, 'opencode.jsonc')
      : join(globalDir, 'opencode.json');
    if (existsSync(projectFile)) return { ide, format: 'json', container: 'mcp', path: projectFile, detected: true };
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

function planJson(target, command, uninstall) {
  const exists = existsSync(target.path);
  const text = exists ? readFileSync(target.path, 'utf8') : '';
  let config = {};
  if (text.trim()) {
    try {
      config = JSON.parse(text);
    } catch {
      throw new Error(`mcp_config_invalid_json:${target.path} (JSONC/comentários não são editados; ajuste manual)`);
    }
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`mcp_config_invalid_json:${target.path}`);
  }
  const container = (config[target.container] && typeof config[target.container] === 'object')
    ? config[target.container] : {};
  const current = container['aegis'];
  if (uninstall) {
    if (current === undefined) return { target, action: 'unchanged', exists };
    const { aegis: _removed, ...rest } = container;
    config[target.container] = rest;
  } else {
    const entry = entryFor(target, command);
    if (JSON.stringify(current) === JSON.stringify(entry)) return { target, action: 'unchanged', exists };
    container['aegis'] = entry;
    config[target.container] = container;
  }
  return { target, action: exists ? 'update' : 'create', exists, nextText: `${JSON.stringify(config, null, 2)}\n` };
}

const TOML_SECTION = /^\[mcp_servers\.(?:aegis|"aegis"|'aegis')\][^\n]*\n?/m;

function tomlSectionText(command) {
  const args = command.slice(1).map((arg) => JSON.stringify(arg)).join(', ');
  return `[mcp_servers.aegis]\ncommand = ${JSON.stringify(command[0])}\nargs = [${args}]\n`;
}

function planToml(target, command, uninstall) {
  const exists = existsSync(target.path);
  const text = exists ? readFileSync(target.path, 'utf8') : '';
  const match = TOML_SECTION.exec(text);
  let rest = text;
  if (match) {
    const after = text.slice(match.index + match[0].length);
    const nextSection = /^\[/m.exec(after);
    const end = nextSection ? match.index + match[0].length + nextSection.index : text.length;
    rest = `${text.slice(0, match.index)}${text.slice(end)}`;
  }
  if (uninstall) {
    if (!match) return { target, action: 'unchanged', exists };
    return { target, action: 'update', exists, nextText: rest.replace(/\n{3,}/g, '\n\n') };
  }
  const section = tomlSectionText(command);
  if (match && text.slice(match.index, match.index + section.length) === section) {
    return { target, action: 'unchanged', exists };
  }
  const separator = rest.trim() ? (rest.endsWith('\n\n') ? '' : rest.endsWith('\n') ? '\n' : '\n\n') : '';
  return { target, action: exists ? 'update' : 'create', exists, nextText: `${rest}${separator}${section}` };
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
  while (existsSync(candidate)) candidate = `${path}.bak-aegis-${++suffix}`;
  return candidate;
}

export function applyMcpPlan(plan) {
  return plan.map((step) => {
    if (step.action === 'unchanged') return { ide: step.target.ide, path: step.target.path, action: 'unchanged', backup: null };
    mkdirSync(dirname(step.target.path), { recursive: true });
    let backup = null;
    if (step.exists) {
      backup = backupPath(step.target.path);
      copyFileSync(step.target.path, backup);
    }
    const tmp = `${step.target.path}.tmp-aegis-${process.pid}`;
    writeFileSync(tmp, step.nextText);
    renameSync(tmp, step.target.path);
    return { ide: step.target.ide, path: step.target.path, action: step.action, backup };
  });
}

/** @param {string[]} args */
export function parseInstallMcpArgs(args) {
  /** @type {{ dryRun: boolean, yes: boolean, uninstall: boolean, json: boolean, ides: string[] | null, home: string | undefined, forceNpx: boolean }} */
  const parsed = { dryRun: false, yes: false, uninstall: false, json: false, ides: null, home: undefined, forceNpx: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dry-run') parsed.dryRun = true;
    else if (arg === '--yes' || arg === '-y') parsed.yes = true;
    else if (arg === '--uninstall' || arg === '--remove') parsed.uninstall = true;
    else if (arg === '--json') parsed.json = true;
    else if (arg === '--npx') parsed.forceNpx = true;
    else if (arg === '--ide') {
      const value = args[++i];
      if (!value) throw new Error('install_mcp_missing_value:--ide');
      parsed.ides = value === 'all' ? [...MCP_IDES] : value.split(',').map((ide) => ide.trim());
      for (const ide of parsed.ides) {
        if (!MCP_IDES.includes(ide)) throw new Error(`install_mcp_unknown_ide:${ide} (opencode|codex|antigravity|all)`);
      }
    } else if (arg === '--home') {
      parsed.home = args[++i];
      if (!parsed.home) throw new Error('install_mcp_missing_value:--home');
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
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
  let approved = parsed.yes;
  if (!approved && confirm) approved = await confirm(plan);
  if (!approved && process.stdin.isTTY && process.stdout.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question('Aplicar? [s/N] ');
      approved = ['s', 'sim', 'y', 'yes'].includes(answer.trim().toLowerCase());
    } finally {
      rl.close();
    }
  }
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
