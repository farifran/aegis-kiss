/**
 * Sinônimos PT → termos técnicos EN usados pelo ranking lexical do discovery.
 * Mantido em módulo próprio e excluído da seleção de evidência para que as
 * palavras do dicionário não sejam descobertas como código candidato.
 */
export const discoverySynonyms = new Map(Object.entries({
  verificador: ['verify', 'verifier'],
  verificacao: ['verify'],
  verificar: ['verify'],
  verificando: ['verify'],
  pendencia: ['pending'],
  pendente: ['pending'],
  pendentes: ['pending'],
  mapa: ['map'],
  simbolo: ['symbol'],
  simbolos: ['symbol'],
  constante: ['constant'],
  constantes: ['constant'],
  funcao: ['function'],
  funcoes: ['function'],
  comentario: ['comment'],
  comentarios: ['comment'],
  multilinha: ['multiline'],
  supressao: ['suppression'],
  deteccao: ['detection'],
  chamador: ['caller', 'reference'],
  chamadores: ['caller', 'reference'],
  referencia: ['reference'],
  referencias: ['reference'],
  limite: ['limit', 'max'],
  limites: ['limit', 'max'],
  tamanho: ['size', 'bytes'],
  longa: ['long', 'max'],
  longo: ['long', 'max'],
  bug: ['issue'],
  maiuscula: ['uppercase', 'case', 'insensitive'],
  maiusculo: ['uppercase', 'case', 'insensitive'],
  minuscula: ['lowercase', 'case'],
  letra: ['case'],
  macos: ['darwin'],
  edicao: ['edit'],
  bloqueio: ['guard'],
}));

/**
 * Normaliza um termo PT: trim, minúsculas e remoção de acentos.
 * @param {string} term
 * @returns {string}
 */
function normalizeTerm(term) {
  return String(term)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Expande um termo PT para os termos técnicos EN do dicionário.
 * Termos desconhecidos ou vazios retornam [] (sem eco do termo original).
 * O retorno é uma cópia: mutá-la não afeta o dicionário.
 * @param {string} term
 * @returns {string[]}
 */
export function expandDiscoveryTerm(term) {
  if (typeof term !== 'string') {
    return [];
  }
  const normalized = normalizeTerm(term);
  if (!normalized) {
    return [];
  }
  const synonyms = discoverySynonyms.get(normalized);
  return synonyms ? [...synonyms] : [];
}
