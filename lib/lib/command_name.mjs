// Nome do comando nas mensagens ao usuário, pela origem da instalação:
// pacote em node_modules -> npx; vendorizado/dogfooding no repo -> ./aegis.
export const aegisCommand = import.meta.url.includes('/node_modules/') ? 'npx @farifran/aegis' : './aegis';
