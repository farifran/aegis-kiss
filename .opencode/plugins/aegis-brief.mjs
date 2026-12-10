// Plugin OpenCode: injeta o brief do Aegis antes do 1º turno, reutilizando
// a mesma lógica fail-open/dedupe do hook UserPromptSubmit. Adaptador fino:
// V1 (`chat.message`, parte sintética) e V2 (`ctx.session.hook("prompt")`,
// texto anexado ao prompt admitido). O dedupe por demanda+HEAD impede
// injeção dupla se ambos os adaptadores carregarem.
import { resolve } from 'node:path';
import { injectBrief } from '../../lib/lib/brief_injection.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');

export const AegisBriefPlugin = async () => ({
  'chat.message': async (_input, output) => {
    const prompt = (output?.parts ?? [])
      .filter((part) => part?.type === 'text' && !part.synthetic)
      .map((part) => part.text)
      .join('\n');
    const brief = injectBrief(repoRoot, prompt);
    if (brief) output.parts.push({ type: 'text', text: brief, synthetic: true });
  },
});

export default {
  id: 'aegis-brief',
  async setup(ctx) {
    await ctx.session.hook('prompt', (event) => {
      const brief = injectBrief(repoRoot, event?.prompt?.text);
      if (brief) event.prompt.text = `${event.prompt.text}\n\n${brief}`;
    });
  },
};
