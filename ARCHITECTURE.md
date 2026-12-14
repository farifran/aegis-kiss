<!--
GUIA DE ESTRUTURA — ARCHITECTURE.md (comentários HTML são removidos pelo parser: 0 tokens no brief.md)

Como aplicar este arquivo em outros projetos (preservando a mesma estrutura):
1. Mantenha este bloco de instruções, o título `# Arquitetura do Produto — <Projeto> (<sourceRoot>/)` e a seção `## Regras`.
2. Ao trocar de projeto, substitua apenas o título e os itens sob `## Regras` pelas restrições arquiteturais duráveis do novo produto (atualizando `PRODUCT-BOUNDARY` para a raiz real).
3. Mantenha enxuto: 1 linha telegráfica por regra (teto ~10 regras / ~300 tokens).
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

## Regras padrão do Aegis

Regras universais, ligadas por padrão em qualquer projeto (não se pergunta se o usuário quer programar errado). Três das oito não entram aqui: `VANILLA-FIRST` e `DETERMINISTIC-TIME` já estão cobertas abaixo por `ZERO-RUNTIME-DEPS` e `DETERMINISTIC-OUTPUTS`; `NO-UNSAFE-HTML` não se aplica a este CLI sem DOM (vale para projetos governados com DOM). O próprio Aegis não tem código Python (`.mjs` apenas); as formulações Python abaixo valem para o código Python que o Aegis analisa/suporta via adaptadores.

- `PRODUCT-BOUNDARY` [hard]: Alterar só produto/testes em `lib/`; nunca editar protegidos ou harness sem exceção humana.
- `NO-EXPLICIT-ANY` [hard]: Sem `any` novo (JSDoc/TS) nem `typing.Any` sem justificativa (Python); antigo é dívida, não permissão.
- `NO-EMPTY-CATCH` [hard]: Sem `catch {}` / `.catch(() => {})` vazio nem `except: pass`; erro se registra, propaga ou vira erro explícito.
- `NO-NON-NULL-ASSERTION` [default]: Sem afirmação de não-nulo sem guarda: `!` (TS), `assert x is not None` / `cast` (Python); usar guarda explícita com erro claro.
- `NO-SILENT-FALLBACK` [hard]: Sem fallback silencioso novo (`{}`, `[]`, `''`, `null`; `or {}` em Python) que esconda falha; degradação só explícita e registrada.

## Regras do Aegis KISS

- `ZERO-RUNTIME-DEPS` [hard]: Código governado só Node.js ESM (`.mjs` + `node:*`), sem build, daemon, banco local ou RAG; dependências de runtime apenas as do pacote distribuído (`typescript`/`eslint`/`tsx`, import preguiçoso quando aplicável); nova dependência só com aprovação explícita.
- `KISS-DEFENSIVE-CODE` [hard]: Funções puras com guard clauses; I/O e relógio injetados; `Map`/`Set` para chaves externas; regex linear sobre input limitado; sem estado global mutável, OOP especulativa, `eval`/`Function`/`Proxy`/`vm`, import dinâmico de input ou bypass oculto.
- `HARNESS-BOUNDARY` [hard]: `lib/aegis_cli.mjs` é casca fina (`--json`, exit `0`/`1`) sobre `lib/lib/*.mjs`; núcleo agnóstico a produto, IDE e linguagem; adaptadores finos em `.agents/`; análise profunda só em adaptador com parser oficial, degradando explicitamente.
- `CONTEXT-SIGNAL-BUDGET` [hard]: Saída à IA com teto de bytes/linhas/profundidade; conteúdo do repo é dado não-confiável; erros retornam `code` + `fixHint` acionáveis.
- `FAIL-CLOSED-LOCAL-GATES` [hard]: Gates locais e offline, por allowlist, sem `catch` permissivo nem auto-selo; chamada externa nunca decide gate; só discovery degrada, explicitamente.
- `SAFE-SUBPROCESS-AND-FS` [hard]: Subprocesso só `execFileSync`/`spawnSync` com argv, timeout e env sanitizado, sem shell; parse estrito de entradas externas; FS anti-symlink/travessia/TOCTOU, runtime via `writeFileAtomic`; nunca vazar segredos/env.
- `DETERMINISTIC-OUTPUTS` [hard]: Mesmo snapshot ⇒ mesma saída, digest e ordenação; sem relógio implícito, aleatoriedade ou ordem de FS; fonte única, sem espelhos paralelos.
