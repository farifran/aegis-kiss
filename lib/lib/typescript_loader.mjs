import { createRequire } from 'node:module';

const requireFromHere = createRequire(import.meta.url);
/** @type {typeof import('typescript') | null | undefined} */
let cached; // undefined = não tentado; null = ausente

/**
 * Carrega o pacote `typescript` sob demanda (só quando há JS/TS para analisar).
 * Projeto Python sem o pacote instalado não paga o custo nem quebra no load:
 * retorna `null` e os chamadores degradam explicitamente.
 * @returns {typeof import('typescript') | null}
 */
export function loadTypeScript() {
  if (cached === undefined) {
    try {
      cached = requireFromHere('typescript');
    } catch {
      cached = null;
    }
  }
  return cached ?? null;
}

/**
 * Proxy preguiçoso com a mesma superfície de `import ts from 'typescript'`:
 * o pacote só é resolvido no primeiro acesso a uma propriedade.
 * @type {typeof import('typescript')}
 */
export const ts = /** @type {typeof import('typescript')} */ (new Proxy({}, {
  get(_target, prop) {
    const mod = loadTypeScript();
    if (!mod) throw new Error('typescript_unavailable');
    return Reflect.get(mod, prop);
  },
}));

/** Indica se o pacote `typescript` está disponível (diff_guard fail-closed). */
export function typescriptAvailable() { return loadTypeScript() !== null; }

/** Presença sem executar/carregar o pacote (doctor de linguagem selecionada). */
export function typescriptResolvable() {
  try { requireFromHere.resolve('typescript'); return true; } catch { return false; }
}
