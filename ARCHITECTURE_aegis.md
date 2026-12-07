<!--
GUIA DE ESTRUTURA — ARCHITECTURE.md (comentários HTML são removidos pelo parser: 0 tokens no brief.md)

Como ativar este arquivo para desenvolver o Aegis KISS com o próprio Aegis (dogfooding / marco S1):
1. Substitua `ARCHITECTURE.md` por este arquivo quando encerrar o uso deste repo com `src/askesis/` (ou ao extrair o Aegis KISS para repositório próprio).
2. Atualize `<raiz-do-aegis>/` abaixo para a raiz de código válida escolhida (`src/` ou `lib/`, já que `scripts/` é bloqueado em `forbiddenSourceRoots` de `workspace_observer.mjs`).
3. Alinhe `.harness/config/project.json` (`sourceRoots`, `protectedPaths`, `testCommand`) e adote testes `*.test.mjs` para reconhecimento por `isProductTestPath`.
4. Mantenha enxuto: 1 linha telegráfica por regra (teto ~10 regras / ~300 tokens) e não duplique `AGENTS.md` nem `project.json`.

Sintaxe obrigatória do parser (`scripts/lib/architecture_rules.mjs`):
- `- `ID-UPPER-KEBAB` [hard|default] [forbid: tok1, tok2]: regra objetiva`
  - `ID`: ASCII maiúsculo sem espaços (`[A-Z0-9_-]+`; IDs com espaço são ignorados pelo parser).
  - `[hard]`: obrigatório — conflito deve ser exposto e corrigido, nunca oferecido como alternativa.
  - `[default]`: padrão — exceção exige deliberação humana explícita.
  - `[forbid: ...]`: opcional — omitido propositalmente abaixo em APIs (`Date.now()`, `eval`, `execSync`) que aparecem como alvos de fixtures/testes do próprio analisador estático (cobertas por `eslint.config.js` em código de produção).
-->

# Arquitetura do Produto — Aegis KISS (`<raiz-do-aegis>/`)

## Regras

- `HARNESS-BOUNDARY` [hard]: Alterar apenas código/testes do núcleo na raiz configurada; nunca acoplar regras de produto de demonstração nem editar arquivos protegidos ou o guarda ativo sem exceção humana.
- `ZERO-RUNTIME-DEPS` [hard]: ESM puro em Node.js (`node:*`) com zero `dependencies` de runtime, sem daemon, banco local ou RAG/embeddings; novas `devDependencies` exigem aprovação explícita.
- `LOCAL-ZERO-TOKEN-CORE` [hard]: Discovery, validação de contrato e check rodam 100% locais e offline (0 tokens LLM, sub-segundo com tetos de bytes/linhas); única chamada externa é `gh` em `issue_intake.mjs`.
- `SAFE-SUBPROCESS-AND-FS` [hard]: Subprocessos usam apenas `execFileSync`/`spawnSync` com `argv` explícito (sem shell interpolation nem avaliação dinâmica); escritas em `.harness/runtime/` são atômicas (`writeFileAtomic`) e caminhos passam por validação anti-symlink/anti-travessia.
- `FAIL-CLOSED-GATES` [hard]: Portões de autoridade (`guard-path`, `verify-contract`, `check`, hooks) falham fechado em erro, symlink ou ausência de git e bloqueiam auto-selo pela IA; apenas o discovery pode degradar com fallback explícito.
- `OFFICIAL-JS-TS-PARSER` [hard]: Análise de código JS/TS (símbolos, imports, comentários, asserções e chamadores) usa apenas TypeScript Compiler API e ESLint; proibido parsing artesanal por regex sobre JS/TS (salvo pré-filtros literais antes da AST).
- `DETERMINISTIC-OUTPUTS` [hard]: Digests, ordenação (`compareCodeUnits`, `canonicalDigest`) e saídas (`brief.md`, `--json`, selos) devem ser determinísticos para o mesmo snapshot, sem relógio implícito nem aleatoriedade.
- `IDE-AGNOSTIC-CORE` [default]: `AGENTS.md`, `aegis_cli.mjs` e `lib/*` mantêm contrato agnóstico à IDE (CLI + `--json` com `code`/`fixHint`, exit `0`/`1`, schemas versionados); integrações específicas ficam nos adaptadores finos (`.agents/`).
- `SINGLE-SOURCE-PARSIMONY` [default]: Reusar fontes únicas existentes (`workspace_observer.mjs`, `workspace_skeleton.mjs`, `canonical_json.mjs`, `contract_verifier.mjs`) sem espelhos JSON paralelos nem lógica duplicada de fronteira.
