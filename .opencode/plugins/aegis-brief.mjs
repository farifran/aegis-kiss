// Plugin OpenCode: injeta o brief do Aegis antes do 1º turno, reutilizando
// a mesma lógica fail-open/dedupe do hook UserPromptSubmit. Adaptador fino:
// V1 (`chat.message`, parte sintética) e V2 (`ctx.session.hook("prompt")`,
// texto anexado ao prompt admitido). O dedupe por demanda+HEAD impede
// injeção dupla se ambos os adaptadores carregarem.
import { resolve } from 'node:path';
import process from 'node:process';
import { injectBrief } from '../../lib/lib/brief_injection.mjs';
import { resolveHookRepoRoot } from '../../lib/lib/hook_runtime.mjs';

const packageRoot = resolve(import.meta.dirname, '../..');

function resolvePluginRepoRoot(...directories) {
  const explicitEnvRoot = typeof process.env['AEGIS_ROOT'] === 'string' ? process.env['AEGIS_ROOT'].trim() : '';
  if (explicitEnvRoot) return resolve(explicitEnvRoot);
  for (const dir of directories) {
    if (typeof dir === 'string' && dir.trim().length > 0) return resolve(dir.trim());
  }
  return resolveHookRepoRoot({ packageRoot, env: process.env, cwd: process.cwd() });
}

export const AegisBriefPlugin = async (input) => {
  const repoRoot = resolvePluginRepoRoot(input?.directory, input?.worktree);
  return {
    'chat.message': async (_input, output) => {
      const prompt = (output?.parts ?? [])
        .filter((part) => part?.type === 'text' && !part.synthetic)
        .map((part) => part.text)
        .join('\n');
      const brief = injectBrief(repoRoot, prompt);
      if (brief) output.parts.push({ type: 'text', text: brief, synthetic: true });
    },
  };
};

export default {
  id: 'aegis-brief',
  async setup(ctx) {
    const repoRoot = resolvePluginRepoRoot(ctx?.location?.directory, ctx?.directory);
    await ctx.session.hook('prompt', (event) => {
      const brief = injectBrief(repoRoot, event?.prompt?.text);
      if (brief) event.prompt.text = `${event.prompt.text}\n\n${brief}`;
    });
  },
};
