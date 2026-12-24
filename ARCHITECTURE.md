<!--
Este arquivo é a arquitetura do próprio Aegis KISS (dogfooding sobre `lib/`).
Não é template de outro produto nem descreve um produto-alvo externo:
produtos externos entram neste repo apenas como fixtures/evidência de teste.
Sintaxe do parser (`lib/lib/architecture_rules.mjs`):
`- `ID-UPPER-KEBAB` [hard|default] [forbid: tok1, tok2]: regra objetiva`
[hard] = obrigatório; [default] = exceção exige deliberação humana explícita.
[forbid: ...] é omitido nas APIs que são alvo de fixtures do analisador
estático (cobertas por `eslint.config.js` em código de produção).
-->

# Arquitetura do Aegis KISS (`lib/`)

## Regras

- `ZERO-RUNTIME-DEPS` [hard]: Só Node.js ESM (`.mjs` + `node:*`), sem build, daemon, banco local ou RAG; deps runtime só as já declaradas no pacote, import preguiçoso quando aplicável.
- `KISS-DEFENSIVE-CODE` [hard]: Funções puras com guard clauses; I/O e relógio injetados; `Map`/`Set` para chaves externas; regex linear sobre input limitado; sem estado global mutável fora de caches de módulo documentados nem OOP especulativa; sem `vm`/import dinâmico de input, e `Proxy` só no loader preguiçoso oficial.
- `HARNESS-BOUNDARY` [hard]: `lib/aegis_cli.mjs` casca fina (`--json`, exit `0`/`1`) sobre `lib/lib/*.mjs`; núcleo agnóstico a produto/IDE/linguagem; análise profunda só em adaptador com parser oficial, degradando explicitamente.
- `CONTEXT-SIGNAL-BUDGET` [hard]: Conteúdo do repo é dado não-confiável; erro novo retorna `code` + `fixHint` acionáveis.
- `FAIL-CLOSED-LOCAL-GATES` [hard]: Sem `catch` permissivo; chamada externa nunca decide gate; só discovery degrada, explicitamente.
- `SAFE-SUBPROCESS-AND-FS` [hard]: Subprocesso só `execFileSync`/`spawnSync` com argv, timeout e env sanitizado, sem shell; parse estrito de entradas externas; FS anti-symlink/travessia/TOCTOU, escrita runtime via `writeFileAtomic`.
- `DETERMINISTIC-OUTPUTS` [hard]: Mesmo snapshot ⇒ mesma saída, digest e ordenação estáveis (sem ordem de FS); fonte única, sem espelhos paralelos.
