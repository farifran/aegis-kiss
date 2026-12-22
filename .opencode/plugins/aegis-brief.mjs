// Plugin OpenCode: injeta o brief do Aegis antes do 1º turno, reutilizando
// a mesma lógica fail-open/dedupe do hook UserPromptSubmit. Adaptador fino:
// V1 (`chat.message`, parte sintética) e V2 (`ctx.session.hook("prompt")`,
// texto anexado ao prompt admitido). O dedupe por demanda+HEAD impede
// injeção dupla se ambos os adaptadores carregarem.
// Fase 4 anti-bypass (V1 `tool.execute.before`, lançar nega a ferramenta):
// mesma avaliação do hook PreToolUse — internos do Aegis e escrita em
// governança negados no consumidor, exceção só com selfDev declarado.
// O caminho V2 conhecido aqui só expõe hook de prompt; sem API de ferramenta
// confirmada, ele não finge cobertura anti-bypass.
import { resolve } from 'node:path';
import process from 'node:process';
import { injectEnvelope } from '../../lib/lib/brief_injection.mjs';
import {
  evaluateAntiBypass,
  extractHookTargetPaths,
  resolveHookRepoRoot,
} from '../../lib/lib/hook_runtime.mjs';

const packageRoot = resolve(import.meta.dirname, '../..');

function resolvePluginRepoRoot(...directories) {
  const explicitEnvRoot = typeof process.env['AEGIS_ROOT'] === 'string' ? process.env['AEGIS_ROOT'].trim() : '';
  if (explicitEnvRoot) return resolve(explicitEnvRoot);
  for (const dir of directories) {
    if (typeof dir === 'string' && dir.trim().length > 0) return resolve(dir.trim());
  }
  return resolveHookRepoRoot({ packageRoot, env: process.env, cwd: process.cwd() });
}

function assertAntiBypass(repoRoot, toolName, args) {
  const argRecord = args && typeof args === 'object' ? args : {};
  let decision;
  try {
    decision = evaluateAntiBypass({
      repositoryRoot: repoRoot,
      packageRoot,
      toolName: typeof toolName === 'string' ? toolName : '',
      command: typeof argRecord.command === 'string' ? argRecord.command : null,
      targetPaths: extractHookTargetPaths({ tool_input: argRecord }),
    });
  } catch {
    throw new Error('[AEGIS][GUARD] [AEGIS_CONFIG_INVALID] Configuração do projeto ilegível/inválida; plugin nega por fail-closed até a config ser corrigida.');
  }
  if (!decision.allowed) {
    throw new Error(`[AEGIS][GUARD] [${decision.code}] ${decision.reason} | Ação: ${decision.fixHint}`);
  }
}

export const AegisBriefPlugin = async (input) => {
  const repoRoot = resolvePluginRepoRoot(input?.directory, input?.worktree);
  return {
    'tool.execute.before': async (toolInput, output) => {
      assertAntiBypass(repoRoot, toolInput?.tool, output?.args);
    },
    'chat.message': async (_input, output) => {
      const prompt = (output?.parts ?? [])
        .filter((part) => part?.type === 'text' && !part.synthetic)
        .map((part) => part.text)
        .join('\n');
      const brief = injectEnvelope(repoRoot, prompt);
      if (brief) output.parts.push({ type: 'text', text: brief, synthetic: true });
    },
  };
};

export default {
  id: 'aegis-brief',
  async setup(ctx) {
    const repoRoot = resolvePluginRepoRoot(ctx?.location?.directory, ctx?.directory);
    await ctx.session.hook('prompt', (event) => {
      const brief = injectEnvelope(repoRoot, event?.prompt?.text);
      if (brief) event.prompt.text = `${event.prompt.text}\n\n${brief}`;
    });
  },
};
