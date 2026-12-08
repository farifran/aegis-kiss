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

## Regras

- `ZERO-RUNTIME-DEPS` [hard]: Vanilla Node.js ESM (`.mjs` + `node:*`), sem build/transpilação nem `dependencies` de runtime, sem daemon, banco local ou RAG; novas `devDependencies` exigem aprovação explícita.
- `KISS-DEFENSIVE-CODE` [hard]: Funções puras pequenas com guard clauses, fluxo linear auditável e I/O/relógio injetados por parâmetro; chaves externas usam `Map`/`Set` (nunca `{}`), regex sobre input acotado é linear (anti-ReDoS) e ramificações têm `default` fechado; proibido OOP especulativa, estado global mutável, metaprogramação (`eval`/`Function`/`Proxy`/`vm`/dynamic `import()` de input) e flags/env ocultas de bypass.
- `HARNESS-BOUNDARY` [hard]: `lib/aegis_cli.mjs` é casca fina (`--json` + exit `0`/`1`) sobre `lib/lib/*.mjs`; núcleo agnóstico a produto, IDE (adaptadores finos em `.agents/`) e linguagem — análise estática profunda fica isolada em adaptadores com parsers oficiais (sem regex artesanal sobre AST), degradando explicitamente quando ausente.
- `CONTEXT-SIGNAL-BUDGET` [hard]: Toda saída à IA (`brief.md`, discovery, erros CLI) impõe tetos rígidos de bytes/linhas/profundidade, delimita conteúdo do repo/issue/contrato como dado não-confiável (anti-prompt-injection), prioriza evidência densa e retorna `code` + `fixHint` acionáveis para reduzir tokens e turnos.
- `FAIL-CLOSED-LOCAL-GATES` [hard]: Portões (`guard-path`, `verify-contract`, `check`, hooks) rodam locais, offline e sub-segundo (0 tokens LLM) e falham fechado por allowlist (nunca `catch` permissivo nem auto-selo pela IA); apenas discovery degrada com fallback explícito e chamadas externas (`gh`, LLM consultivo) nunca decidem portão.
- `SAFE-SUBPROCESS-AND-FS` [hard]: Subprocessos usam apenas `execFileSync`/`spawnSync` com `argv` explícito, timeout e `env` sanitizado (sem shell); entradas externas passam por parse estrito sem espalhar chaves arbitrárias; FS evita TOCTOU (valida anti-symlink/anti-travessia e opera no caminho canônico/bytes já lidos), grava `.harness/runtime/` com `writeFileAtomic` e nunca vaza segredos/`env` em logs ou artefatos.
- `DETERMINISTIC-OUTPUTS` [hard]: Digests, ordenação (`compareCodeUnits`, `canonicalDigest`) e saídas (`brief.md`, `--json`, selos) são determinísticos para o mesmo snapshot (sem relógio implícito, aleatoriedade ou ordem de FS) e derivados de fonte única sem espelhos paralelos.
