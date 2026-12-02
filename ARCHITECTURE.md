<!--
GUIA DE ESTRUTURA — ARCHITECTURE.md (comentários HTML são removidos pelo parser: 0 tokens no brief.md)

Como aplicar este arquivo em outros projetos (preservando a mesma estrutura):
1. Mantenha este bloco de instruções, o título `# Arquitetura do Produto — <Projeto> (<sourceRoot>/)` e a seção `## Regras`.
2. Ao trocar de projeto, substitua apenas o título e os itens sob `## Regras` pelas restrições arquiteturais duráveis do novo produto (atualizando `PRODUCT-BOUNDARY` para a raiz real).
3. Mantenha enxuto: 1 linha telegráfica por regra (teto ~10 regras / ~300 tokens).
4. Não duplique aqui:
   - disciplina cognitiva do agente (já está em `AGENTS.md`);
   - lista de `protectedPaths` ou comandos de lint/typecheck/teste (já estão em `.harness/config/project.json` — em repos *brownfield* com ESLint legado, defina `lintCommand` para rodar o linter do projeto e manter o [`eslint.config.js`](eslint.config.js) do Aegis em modo *diff-aware*; em repos novos/alinhados, omita `lintCommand` para aplicar [`eslint.config.js`](eslint.config.js) no todo);
   - tokens já listados em `[forbid: ...]`.

Sintaxe obrigatória do parser (`scripts/lib/architecture_rules.mjs`):
- `- `ID-UPPER-KEBAB` [hard|default] [forbid: tok1, tok2]: regra objetiva`
  - `ID`: ASCII maiúsculo sem espaços (`[A-Z0-9_-]+`; IDs com espaço são ignorados pelo parser).
  - `[hard]`: obrigatório — conflito deve ser exposto e corrigido, nunca oferecido como alternativa.
  - `[default]`: padrão — exceção exige deliberação humana explícita.
  - `[forbid: ...]`: opcional — lista separada por vírgulas, cobrada mecanicamente em `contract.md` apenas em regras `[hard]`.
- Checklist rápido de categorias para novos projetos: fronteira, stack/deps, dados/privacidade, segurança/sinks, determinismo, tipagem/erros, guardrails e reuso de módulos-chave.
-->

# Arquitetura do Produto — Askesis (`src/askesis/`)

## Regras

- `PRODUCT-BOUNDARY` [hard]: Alterar apenas produto/testes em `src/askesis/`; nunca editar arquivos protegidos ou o harness sem exceção humana.
- `VANILLA-TS` [default]: Vanilla TypeScript e Web APIs nativas (DOM, IndexedDB, Web Worker, Web Crypto); sem frameworks UI nem novas deps sem aprovação.
- `LOCAL-FIRST-E2E` [hard]: Dados residem em IndexedDB; sync em nuvem é opt-in com AES-GCM no Web Worker e zero envio de texto plano, PII ou telemetria.
- `NO-UNSAFE-HTML` [hard] [forbid: innerHTML, insertAdjacentHTML, createContextualFragment]: Proibido em sinks sensíveis (`ui.aiResponse`, `ui.confirmModalText`, `ui.syncWarningText`); usar DOMPurify + `replaceChildren` ou `textContent`.
- `BITMASK-SPLIT-STATE` [default]: Estado centralizado bitmask-first em `state.ts` com persistência split (core + logs); evitar re-render global e manter crypto/merge no Web Worker.
- `DETERMINISTIC-TIME` [hard] [forbid: Date.now(), new Date()]: Lógica pura de domínio/merge/streaks recebe timestamp/data por parâmetro explícito.
- `STRICT-TYPES` [hard]: Tipagem estrita, sem `any` nem `catch` vazio; falhas e conflitos sempre explícitos.
- `GUARDRAILS-AND-LOCALES` [hard]: Paridade estrita em `locales/{pt,en,es}.json` (chaves, plurais, placeholders), preservar `__WB_MANIFEST`/`precacheAndRoute` em `sw.js` e não desabilitar guardrails.
- `PARSIMONY` [default]: Reusar módulos existentes (`services/habitActions/*`, `services/dataMerge/*`, `services/selectors.ts`) antes de criar novos.
