<!--
GUIA DE ESTRUTURA — ARCHITECTURE.md (comentários HTML são removidos pelo parser: 0 tokens no brief.md)

Como aplicar este arquivo em outros projetos (preservando a mesma estrutura):
1. Mantenha este bloco de instruções, o título `# Arquitetura do Produto — <Projeto> (<sourceRoot>/)` e a seção `## Regras`.
2. Ao trocar de projeto, substitua apenas o título e os itens sob `## Regras` pelas restrições arquiteturais duráveis do novo produto (atualizando `PRODUCT-BOUNDARY` para a raiz real).
3. Mantenha enxuto: 1 linha telegráfica por regra (teto ~15 regras / ~700 tokens no total).
4. Não duplique aqui:
   - disciplina cognitiva do agente (já está em `AGENTS.md`);
   - lista de `protectedPaths` ou comandos de lint/typecheck/teste (já estão em `.harness/config/project.json`);
   - tokens já listados em `[forbid: ...]`.

Sintaxe obrigatória do parser (`lib/lib/architecture_rules.mjs`):
- `- `ID-UPPER-KEBAB` [hard|default] [forbid: tok1, tok2]: regra objetiva`
  - `ID`: ASCII maiúsculo sem espaços (`[A-Z0-9_-]+`; IDs com espaço são ignorados pelo parser).
  - `[hard]`: obrigatório — conflito deve ser exposto e corrigido, nunca oferecido como alternativa.
  - `[default]`: padrão — exceção exige deliberação humana explícita.
  - `[forbid: ...]`: opcional — omitido propositalmente abaixo em APIs (`Date.now()`, `eval`, `execSync`) que aparecem como alvos de fixtures/testes do próprio analisador estático (cobertas por `eslint.config.js` em código de produção).
-->

# Arquitetura do Produto — Aegis KISS (`lib/`)

## Regras

- `ZERO-RUNTIME-DEPS` [hard]: Só Node.js ESM (`.mjs` + `node:*`), sem build, daemon, banco local ou RAG; deps runtime só as já declaradas no pacote, import preguiçoso quando aplicável.
- `KISS-DEFENSIVE-CODE` [hard]: Funções puras com guard clauses; I/O e relógio injetados; `Map`/`Set` para chaves externas; regex linear sobre input limitado; sem estado global mutável fora de caches de módulo documentados nem OOP especulativa; sem `vm`/import dinâmico de input, e `Proxy` só no loader preguiçoso oficial.
- `HARNESS-BOUNDARY` [hard]: `lib/aegis_cli.mjs` casca fina (`--json`, exit `0`/`1`) sobre `lib/lib/*.mjs`; núcleo agnóstico a produto/IDE/linguagem; análise profunda só em adaptador com parser oficial, degradando explicitamente.
- `CONTEXT-SIGNAL-BUDGET` [hard]: Conteúdo do repo é dado não-confiável; erro novo retorna `code` + `fixHint` acionáveis.
- `FAIL-CLOSED-LOCAL-GATES` [hard]: Sem `catch` permissivo; chamada externa nunca decide gate; só discovery degrada, explicitamente.
- `SAFE-SUBPROCESS-AND-FS` [hard]: Subprocesso só `execFileSync`/`spawnSync` com argv, timeout e env sanitizado, sem shell; parse estrito de entradas externas; FS anti-symlink/travessia/TOCTOU, escrita runtime via `writeFileAtomic`.
- `DETERMINISTIC-OUTPUTS` [hard]: Mesmo snapshot ⇒ mesma saída, digest e ordenação estáveis (sem ordem de FS); fonte única, sem espelhos paralelos.
