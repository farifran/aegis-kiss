// Nome do comando nas mensagens ao usuário, pela origem da instalação:
// pacote instalado (segmentos exatos node_modules/@farifran/aegis) -> npx;
// vendorizado/dogfooding no repo -> ./aegis. Um repo qualquer sob um
// diretório chamado node_modules, ou um pacote vizinho (@farifran/aegis-*),
// não conta como instalação.
/**
 * Indica se o módulo veio do pacote instalado (node_modules/@farifran/aegis).
 * @param {string} moduleUrl
 * @returns {boolean}
 */
export function isInstalledPackage(moduleUrl) {
  let pathname;
  try {
    pathname = new URL(moduleUrl).pathname;
  } catch {
    return false;
  }
  const segments = pathname.split('/').filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  for (let i = 0; i + 2 < segments.length; i += 1) {
    if (segments[i] === 'node_modules' && segments[i + 1] === '@farifran' && segments[i + 2] === 'aegis') {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} moduleUrl
 * @returns {string}
 */
export function resolveAegisCommand(moduleUrl) {
  return isInstalledPackage(moduleUrl) ? 'npx @farifran/aegis' : './aegis';
}

export const aegisCommand = resolveAegisCommand(import.meta.url);
