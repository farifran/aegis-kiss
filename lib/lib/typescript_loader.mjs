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
 * Indica se o pacote `typescript` está disponível (tenta carregar, usa cache).
 * Útil para diagnóstico e testes.
 * @returns {boolean}
 */
export function typescriptAvailable() {
  return loadTypeScript() !== null;
}

/**
 * Limpa o cache de carregamento do `typescript` para forçar nova tentativa.
 * @returns {boolean} `true` se havia uma tentativa anterior em cache
 *   (`cached !== undefined`), `false` caso contrário.
 */
export function resetTypeScriptCache() {
  const hadAttempt = cached !== undefined;
  cached = undefined;
  return hadAttempt;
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
