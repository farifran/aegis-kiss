# Aegis KISS

> [!NOTE]
> **Modo atual (*dogfooding* sobre `lib/`):** o núcleo do Aegis está em `lib/` e é auto-vigiado por `.harness/config/project.json` (`"sourceRoots": ["lib"]`) e [`ARCHITECTURE.md`](ARCHITECTURE.md), sem `src/` neste repositório.

**Harness local-first para IDEs com agentes de IA.** Realiza descoberta local determinística e enxuta (0 tokens), combina disciplina de execução ([`AGENTS.md`](AGENTS.md)) e restrições arquiteturais do software ([`ARCHITECTURE.md`](ARCHITECTURE.md)) reduzindo *context rot*, e impõe verificações mecânicas locais (milissegundos, 0 tokens) em torno de escopo, arquitetura e provas executáveis — preservando o humano como juiz final da lógica.

---

## Instalação (pré-1.0)

Requer **Node >= 22** e **git**. O pacote `@farifran/aegis` ainda **não foi publicado** no npm; até lá, instale a partir de um tarball local (`npm pack` neste repo):

```bash
# projeto Node/TypeScript
npm i -D ./farifran-aegis-0.1.0.tgz && npx aegis init --yes
# projeto Python (sem criar package.json no repo)
npm exec --yes --package=./farifran-aegis-0.1.0.tgz -- aegis init --yes
# após a publicação no npm, o equivalente será:
# npm i -D @farifran/aegis && npx aegis init --yes
```

- **Idempotente e orientado à IDE:** `aegis init --dry-run --json` inspeciona o repo (0 tokens), emite o plano e `questions` de intenção (dados, dependências, fronteiras) quando ainda não há `ARCHITECTURE.md`; o agente pergunta no chat e grava com `aegis init --yes --answers respostas.json`. Sem `--yes`, o `init` só mostra o preview e sai. Não sobrescreve arquivos existentes sem `--force`.
- **Adaptador por IDE:** detecta a IDE operando (`.opencode/`, `.agents/`, `.claude/`, `.cursor/` ou ambiente; `--ide <nome>` vence) e instala apenas o adaptador fino dela (plugin OpenCode `.opencode/plugins/aegis-brief.js` ou hooks Antigravity, Claude Code e Cursor). IDE desconhecida ou ambígua: aviso claro, sem instalar adaptador. `--git-hook` instala `pre-commit` seguro (`aegis pre-commit`) se ainda não existir.
- **Diagnósticos locais:** rode `aegis doctor [--json]` (0 tokens, somente-leitura) para validar Node >= 22, Git, `project.json`, `ARCHITECTURE.md`, higiene de `.gitignore` (symlink `node_modules/`), integridade dos adaptadores/extensão OpenCode `.js` e segurança do `pre-commit`; recomendações também aparecem no `init` e no `status` — nunca atualização automática.
- **Raiz sem `src/`:** projetos com código na raiz detectam `"sourceRoots": ["."]`, protegendo `.harness/`, adaptadores, configs e build.

Links rápidos: resumo em inglês em [README.en.md](https://github.com/farifran/aegis-kiss/blob/main/README.en.md) · contrato de risco alto (adversarial/mutation) em [docs/contrato-risco-alto.md](https://github.com/farifran/aegis-kiss/blob/main/docs/contrato-risco-alto.md) · MCP em [docs/mcp.md](https://github.com/farifran/aegis-kiss/blob/main/docs/mcp.md) · reviewer externo opcional (OpenAI-compatível/Ollama, fora do core) em [`tools/external-reviewer.mjs`](https://github.com/farifran/aegis-kiss/blob/main/tools/external-reviewer.mjs) · licença Apache-2.0 ([LICENSE](LICENSE)).

*(Nos exemplos abaixo, `./aegis` é a forma dogfooding deste repo; em projetos instalados via pacote, o comando é `npx @farifran/aegis`.)*

---

## Por que o Aegis faz sentido (e quando se retira)

O Discovery não compete com a busca da IDE em velocidade — compete em **confiança e orçamento de contexto**: teto de evidência de 8 KB, estado explícito de incerteza (`CANDIDATES` / `UNKNOWN` / `INCOMPLETE` / `NOT_APPLICABLE`), exclusões respeitadas, regras de arquitetura sempre presentes e saída reproduzível.

Quando o alvo já é conhecido ou a tarefa é trivial, **o Aegis se retira**: o hook não injeta brief se a demanda nomeia um arquivo existente, e `check --allow` dispensa contrato e selo. O custo do fluxo só se paga quando há exploração ou risco a evitar — especialmente em modelos menores/locais ou sessões longas.

Foco de linguagens: **TypeScript/JavaScript e Python** com parser oficial e degradação explícita nas demais.

1. **Antes da IA pensar (`./aegis brief`):** analisa o código via TypeScript Compiler API / Python `ast`, injeta 100% das regras compactas de [`ARCHITECTURE.md`](ARCHITECTURE.md), fixa `baseCommitSha` e gera `.harness/runtime/brief.md` numerado (teto 8 KB, 1–2 arquivos de maior confiança, imports diretos de 1 salto com `tsconfig` `paths`, chamadores semânticos, testes relacionados, comandos/setup locais e mapa topográfico sob silêncio léxico).
2. **Antes de codar (contrato JSON padrão, decisão de 2026-12-20):** a IA escreve `decision.json` e roda `./aegis apply`, que grava `contract.json` na mesma forma como fonte da verdade e renderiza `contract.md` somente leitura para o selo humano (fronteira de produto, regras `[hard]` de `ARCHITECTURE.md`, zero pendências, paths/símbolos AST reais e cenários com ID único `AC-1..N`); o humano sela com `./aegis verify-contract` em terminal interativo (TTY + `[s/N]`), gravando `contract-verified.json` v2 ancorado no `contractSemanticDigest`. `contract.md` sem `contract.json` não é contrato (só render órfão) e é rejeitado com `CONTRACT_MD_ONLY`; não há parser de prosa nem comando de migração — submeta um `decision.json` via `observe`/`act`. Em risco `normal`, `record-review PASS` é dispensado (`NOT_REQUIRED`); em risco `alto`, exige reviewer independente (`S4.1`).
3. **Depois da implementação (`./aegis check`):** valida escopo git ancorado em `baseCommitSha` (bloqueia alterações fora da fronteira, `amend`/`rebase`, symlinks, renames e exclusão de testes alheios), `DEPENDENCY-FREEZE`, `diff_guard` AST (bloqueia supressões cegas), `tsc --noEmit`, `eslint` universal ou `lintCommand` + `eslint_diff` nas linhas novas, checagens estáticas (imports não declarados + segredos) e suíte de testes estruturada (bloqueia `.only`, `skip`/`todo`, testes ocos, tautologias e exige 1 teste folha aprovado distinto por `AC-1..N`), usando bracket pré/pós com `treeSha` oficial do Git em diretório de objetos temporário e gravando `last-check.json` v3 (`scenarioTrace` + `treeSha`). Em risco `alto`, registre a auditoria S4.2 do diff com `./aegis record-review --stage S4.2 PASS --reviewer <id> --review-digest <sha256>`.

---

## Governança em 3 Camadas

| Camada | Superfície | Papel | Inspiração |
| :--- | :--- | :--- | :--- |
| **1. Disciplina Cognitiva** | [`AGENTS.md`](AGENTS.md) | Governa *como* a IA pensa e age (enxuto e invariante para melhor KV-Cache): ler `brief.md`, escada *YAGNI → reuso → stdlib → mínimo*, mudanças cirúrgicas, evidência sobre suposição e provas falsificáveis. | `andrej-karpathy-skills` + [DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail) |
| **2. Restrições do Software** | [`ARCHITECTURE.md`](ARCHITECTURE.md) | Define *o que este projeto permite, exige ou proíbe* (`- \`ID\` [hard\|default] [forbid: ...]: regra`, teto ~15 regras / ~700 tokens; bloco `<!-- ... -->` removido pelo parser). Fonte única sem espelho JSON. | [DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail) |
| **3. Verificação Mecânica** | `./aegis` + [`eslint.config.js`](eslint.config.js) | Impõe deterministicamente (0 tokens) o que prompt sozinho não garante: contexto AST exato, bloqueio *fail-closed* fora das raízes, `tsc`/`eslint`/AST e vínculo 1:1 `AC-1..N` ↔ testes. | Análise estática local + fronteira de execução |

---

## Fluxo na IDE (4 Passos)

```bash
# 1. Briefing compacto e numerado + regras de ARCHITECTURE.md (0 tokens)
./aegis brief "Sua demanda em linguagem natural"
./aegis brief --files src/a.ts,src/b.ts "Sua demanda"   # prioriza alvos conhecidos
./aegis --issue 42                                      # ou arquivo local .md

# 2. A IA lê brief.md, pergunta só lacunas materiais/conflitos e escreve decision.json
#    (defaults omitidos; arquivos como strings, cenários como arrays). apply absorve dry-run e
#    auto-revisão em risco normal; risco alto exige reviewer independente + record-review PASS.
#    contract.md é render somente leitura de contract.json; sem JSON, é rejeitado (CONTRACT_MD_ONLY)
./aegis next --json
./aegis apply

# 3. Selo humano no terminal interativo (TTY + confirmação [s/N]; nunca auto-carimbado pela IA):
./aegis verify-contract
# Mesma sessão pós-selo por padrão; handoff só com contexto grande: ./aegis handoff --context-bytes N

# 4. Após implementar testes + código, feche num comando (em risco alto, registre S4.2 antes do commit):
./aegis close
```

**Eficiência de turnos:** o `brief.md` já entrega comandos locais, setup de testes (`vitest.setup.*`/`jest.setup.*`), prefixo Node e testes relacionados no Turno 1. Caminhos já listados no `brief.md` são lidos direto no agente principal; buscas fora deles (cobertura parcial ou silêncio léxico) devem ser delegadas ao subagente somente-leitura da IDE (`research`/`explore`).

---

## Comandos Principais

```bash
./aegis init --dry-run --json            # Inspeciona o repo (0 tokens) e emite plano + questions
./aegis init --yes [--git-hook]          # Gera project.json, ARCHITECTURE.md, bloco AGENTS.md e shim da IDE
./aegis brief "<demanda>" [--json]       # Gera .harness/runtime/brief.md (atalho: ./aegis "<demanda>")
./aegis apply [--json]                    # decision.json -> contract.json (mesma forma) + contract.md renderizado
./aegis verify-contract [--dry-run] [--json]  # Valida contrato atual ou sela no terminal (TTY + [s/N])
./aegis record-review PASS|SKIP [--stage S4.1|S4.2] [--reviewer id --review-digest sha256] [--json]  # Atestado S4.1 (contrato) ou S4.2 (diff/treeSha)
./aegis check [--json]                   # Gate mecânico completo (escopo, diff-guard, tsc, lint, AST, testes, treeSha)
./aegis check --allow src/a.ts           # Modo rápido (bug trivial) sem exigir contrato
./aegis check --allow-outside arquivo    # Exceção humana explícita fora da fronteira de produto
./aegis check --targeted                 # Roda só testes afetados pelo diff (declara pulados; não grava carimbo)
./aegis verify-staged [--json]           # Confere se o index staged corresponde exatamente ao último check PASS
./aegis close [--json]                   # Stage dos autorizados + check + gate staged/S4.2 num comando
./aegis observe                          # Envelope caixa-preta JSON: estado + única ação legal + schema/template/contexto
# act (stdin JSON {action,revision,payload}): start|submit_decision|attest_review|close|attest_diff_review; human_seal é projetado ao humano
# submit_decision: decisão completa, ou {accept:true}/{patch:{...}} sobre context.prefilled (pré-validada, só com discovery confiante; proveniência selada em decisions)
./aegis act                              # Executa a ação legal; stdin JSON {action, revision, payload} (protocolo completo; human_seal projetado ao humano)
./aegis handoff [--context-bytes N]      # Mesma sessão abaixo do limiar; acima, handoff com contrato+autorizados (sem brief)
./aegis pre-commit [--json]              # Gate seguro para .git/hooks/pre-commit (libera sem contrato ativo)
./aegis report [--json|--markdown|--explain]  # Resumo pós-commit (VERIFIED mecânico vs ATTESTED local; Opção A / LOCAL_NON_DRIFT)
./aegis guard-path <alvo> [--json]       # Exit 0 só se a IA puder editar o caminho (hooks PreToolUse)
./aegis status [--audit|--explain]       # Estado derivado, confiança VERIFIED/ATTESTED, árvore --explain e diagnósticos
./aegis doctor [--json]                  # Valida ambiente, .gitignore, adaptadores e hooks (0 tokens)
./aegis view [--out <arquivo.html>|-]    # HTML estático somente-leitura de contrato/estado/evidência (padrão: .harness/runtime/viewer.html)
./aegis clean                            # Limpa .harness/runtime/ (preserva produto e .harness/config/)
./aegis help                             # Lista completa de comandos e flags (fonte da verdade)
```

---

## Hooks de IDE, Modelo de Ameaça e Portabilidade

**Integração via hooks (`--json` agnóstico) e plugin OpenCode (camada consultiva):**
- **Bootstrap canônico via CLI:** `./aegis brief "<demanda>"` é sempre a entrada canônica; plugins e hooks de IDE são otimizações opcionais que economizam turnos — se a IDE não carregar o adaptador, perde-se conveniência, nunca o gate (`check`/`verify-staged`/`--ci`).
- **Plugin OpenCode ([`.opencode/plugins/aegis-brief.js`](.opencode/plugins/aegis-brief.js) → [`.opencode/plugins/aegis-brief.mjs`](.opencode/plugins/aegis-brief.mjs)):** compartilha `lib/lib/brief_injection.mjs` (fail-open + dedupe por demanda+`HEAD` + resolução de `node` fora de Bun) e, no V1, nega anti-bypass em `tool.execute.before` com a mesma avaliação do hook.
- **`UserPromptSubmit`:** injeta `brief.md` antes do 1º turno sem gastar turno do modelo (pula quando já há contrato ativo, prompt trivial, `--skip-brief` ou arquivo existente nomeado sem exclusão).
- **`PreToolUse`:** bloqueia *fail-closed* edições fora de `.harness/runtime/decision.json`/`contract.json` e dos arquivos selados (`guard-path`; `contract.md` é render somente leitura), e bloqueia via shell `verify-contract` sem `--dry-run` e escrita direta em `contract-verified.json` / `last-check.json` (reforçado pela detecção de variáveis de sessão de agente em `aegis_cli.mjs`).
- **Anti-bypass Fase 4 (caixa-preta na leitura):** no repo consumidor, o hook (Antigravity/Claude/Cursor, matcher inclui leitura/busca) e o plugin OpenCode V1 (`tool.execute.before`) negam ao modelo ler/editar internos do Aegis — `node_modules/@farifran/aegis/**`, harness vendorizado (`lib/aegis_cli.mjs`, `lib/lib/**`), shims de adaptador e a fonte pública via web — por ferramenta de leitura/busca/glob/web ou shell (`cat`/`grep`/`find` recursivo na raiz, import direto), e negam escrever nos arquivos de governança que ligam o hook (`.harness/config/project.json`, `.agents/hooks.json`, `.claude/settings.json`, `.cursor/hooks.json`, plugin/shim). Executar o canal oficial (`npx @farifran/aegis observe`/`act`, `./aegis`, bin do pacote, MCP `aegis_observe`/`aegis_act`), ler o produto, outros pacotes e a config continua permitido; leitura permitida no Claude não é auto-aprovada (o hook se abstém e a permissão nativa julga). A única exceção é declarada: quem desenvolve o próprio Aegis põe `"selfDev": true` em `.harness/config/project.json` (humano, fora do fluxo do modelo); config inválida nega por *fail-closed*. Limite honesto: hook não é cofre nem sandbox — IDE sem hook carregado (Codex, que só recebe MCP; caminho V2 do plugin OpenCode, que só expõe hook de prompt), busca sem caminho declarado (depende do ignore da IDE), ofuscação/codificação de caminho, symlink de shell pré-existente e processo fora da sessão não são contidos; contenção forte exige sandbox do SO/permissões de filesystem.
- **`Stop`:** roda `./aegis check --json` uma vez ao concluir turno sob contrato selado (pula se `last-check.json` já comprova PASS fresco; proteção anti-loop) e cobra carimbo S4.1 em contratos de risco alto pré-selo.
- **`PreCompact`:** re-injeta o resumo compacto do contrato selado (digest, arquivos autorizados e `AC-*`) ao compactar contexto em Claude Code e Cursor.

Exemplo no **Antigravity** ([`.agents/hooks.json`](.agents/hooks.json) + [`.agents/aegis_hook.mjs`](.agents/aegis_hook.mjs)):

```json
{
  "aegis-integrity-gate": {
    "PreToolUse": [
      {
        "matcher": "edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|run_command|view_file|read_file|grep_search|list_dir|find_by_name|search_files",
        "hooks": [{ "type": "command", "command": "node ./aegis_hook.mjs", "timeout": 15 }]
      }
    ],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node ./aegis_hook.mjs", "timeout": 30 }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node ./aegis_hook.mjs", "timeout": 300 }] }]
  }
}
```

- **Modelo de ameaça (Opção A — `LOCAL_NON_DRIFT`):** `guard-path` (`PreToolUse`) é o controle **preventivo**; `check` (`Stop` / `verify-staged` / `git pre-commit`) é o controle **detetivo** contra edições via shell, commits antecipados e regressões de teste. Provas mecânicas (`check` com `treeSha`) são rotuladas `VERIFIED`; selo humano (TTY + `[s/N]`) e revisões `S4.1`/`S4.2` são rotulados explicitamente como `ATTESTED` (escopo `LOCAL_NON_DRIFT`, sem fingir prova adversarial — que pertence ao CI + aprovação no PR).
- **Git pre-commit opcional (`.git/hooks/pre-commit`):** `if [ -f .harness/runtime/contract.json ]; then exec ./aegis pre-commit; fi` *(prevenção local contra esquecimento; não bloqueia commits sem contrato ativo nem `--allow`; autoridade adversarial fica no CI).*
- **Raízes e Python:** autodetecta `src/`, `app/`, `lib/` (ou `AEGIS_SRC_DIRS=...`). Python usa `ast` da stdlib (`python3`, sem `typescript` nem deps novas) e comandos declarados em `.harness/config/project.json` (`testCommand`, `lintCommand`, `typecheckCommand`; `null` desabilita explicitamente). Discovery reconhece rotas FastAPI (`@app.get/post/...`), campos de modelos (Pydantic/dataclass), metodos `Classe.metodo`, `Protocol`/`TypedDict` como interface, `Enum`, `TypeAlias` e re-exports de `__init__.py`/`__all__`; o check aplica regras Python nos arquivos alterados (except nu/vazio, `Any` inclusive `typing.Any`, `cast()`, import curinga, default mutavel, `print`/`eval`/`exec`, anotacao de parametros/`*args`/`**kwargs` e retorno publicos inclusive metodos), em paridade com as regras JS/TS, e roda typecheck Python por default quando ha config (`pyrightconfig.json`/`[tool.pyright]` ou `mypy.ini`/`[tool.mypy]`, binario do `.venv` do projeto), como o `tsc` para TS.
- **Portabilidade de Lint:** omita `lintCommand` para rodar [`eslint.config.js`](eslint.config.js) universal sobre 100% das raízes; defina `lintCommand` em projetos *brownfield* para manter seu linter legado + `eslint_diff` apenas nas linhas novas; defina `lintCommand: null` para desabilitar.

---

## Formato do contrato (JSON padrão)

Autoria única em `.harness/runtime/decision.json` (arquivos como strings, `:novo` marca novo; cenários como arrays `[kind, title, given, when, then]` com IDs `AC-1..N` gerados por posição). O template projetado pelo envelope (306 B, uma vez por sessão) segue a ordem arquivos→scope→outOfScope→decisions→cenários, omite `risk` (omitido = normal; só `risk:"high"` escala) e tipa o cenário (`main|failure|boundary|invariant`). Não há forma alternativa: objetos `{path,isNew}`/`{id,title,...}`, cenário sem `kind`, `schema` ou `risk:"normal"` explícito são rejeitados. `./aegis apply` grava `contract.json` exatamente nesta forma (fonte da verdade) e renderiza `contract.md` somente leitura com o mesmo digest semântico:

```json
{
  "authorizedFiles": ["src/<arquivo>", "<novo>:novo"],
  "scope": ["<mudança>"],
  "outOfScope": ["<não mexer>"],
  "decisions": ["<decisão>", "<rollback/métrica/invariante>"],
  "scenarios": [
    ["main", "<fluxo>", "<dado>", "<quando>", "<então>"],
    ["failure|boundary|invariant", "<limite>", "<estado>", "<quando>", "<resultado>"]
  ]
}
```

**Tier S (trivial elegível):** `tier:"S"` reduz só a cerimônia de autoria — exatamente 1 arquivo existente JS/TS ou docs (`.md/.mdx/.txt/.rst`) dentro da fronteira, 1 `scope`, 1 cenário, sem `decisions`/`outOfScope` e sem risco alto, sensível ou inferido; qualquer desvio é `CONTRACT_TIER_S_INELIGIBLE` (fail-closed para a cerimônia padrão). Selo humano (TTY), escopo, teste companheiro `AC-1` (só-docs: rastreabilidade dispensada com aviso, suíte de regressão integral) e `check` permanecem integrais, o tier entra no digest selado, quebra de contrato API/UI bloqueia mesmo em risco normal e diff do arquivo autorizado acima de 100 linhas alteradas bloqueia com `TIER_S_DIFF_BUDGET_EXCEEDED`. Arquivo novo, de teste, config/manifesto, governança ou Python não são Tier S nesta fatia.

**Contrato API/UI no `check`:** além de export removido/trocado de kind, a superfície pública compara mecanicamente membros de interface/type-objeto (ex.: Props — removido, opcional→requerido, requerido novo, tipo alterado), parâmetros/retorno de função (removido, opcional→requerido, requerido novo, tipo/retorno alterado), literais de union e membros de enum/classe. Risco alto e Tier S bloqueiam sem reconhecimento; risco normal/CI avisa; `Quebra API: <simbolo>: <motivo>` em `decisions` reconhece na cerimônia padrão. Aditivo (parâmetro/membro opcional novo, literal novo), renomear parâmetro posicional e mudar valor de `const` não são julgados; assinatura truncada e Python/Go/Rust degradam sem inventar quebra.

Não há autoria em Markdown: um `contract.md` sem `contract.json` irmão (mesmo com seções `## Escopo`/`## Arquivos`/`## Casos de prova`) é rejeitado com `CONTRACT_MD_ONLY`, e carimbos v1 (`contract_verified.v1`/`contract_review_stamp.v1`) são inválidos — re-registre a revisão e re-sele. Contratos gravados em formas antigas também são inválidos: re-submeta a decisão e re-sele. O digest semântico é derivado só dos dados JSON; o render nunca é parseado.

---

## Estrutura, Benchmarks e Scripts NPM

- [`lib/aegis_cli.mjs`](lib/aegis_cli.mjs): entrada CLI única (`aegis help` é a fonte da verdade).
- `lib/lib/`: núcleo determinístico (Discovery/brief, contrato, gate `check`, `init`, `guard-path` e E/S segura).
- [`.agents/`](.agents/) + [`.opencode/plugins/`](.opencode/plugins/): adaptadores finos por IDE.
- [`tools/external-reviewer.mjs`](tools/external-reviewer.mjs): reviewer externo opcional (fora do core).
- [`benchmarks/discovery/holdout_aegis.mjs`](benchmarks/discovery/holdout_aegis.mjs): benchmark holdout executável do Discovery (sem snapshots congelados em docs).

```bash
npm test                        # Suíte de testes do harness (node --test, 0 deps)
npm run aegis:bench:holdout     # Benchmark holdout do Discovery sobre lib/
npm run aegis:lint              # ESLint no harness e raízes configuradas
npm run aegis:verify-structure  # lint + check --skip-diff
npm run aegis:check             # Atalho para ./aegis check
```

---

## Backlog e Manutenção (KISS)

- **S2 — Calibração medida do Discovery (`source_evidence.mjs`):** manter calibração conservadora e só alterar heurísticas após replicar o benchmark em um segundo repo `300+` arquivos.
- **S3 — Modularização dos testes (`lib/substrates/test/test_discovery_and_cli.test.mjs`):** extrair `_helpers.mjs` enxuto e dividir o arquivo único por domínio preservando 100% das asserções (`node --test`).
- **S4 — Reviewer somente-leitura (`S4.1`/`S4.2`):** entregue via carimbo `record-review` + `tools/external-reviewer.mjs` opcional e gatilho no hook proporcional ao risco (núcleo 100% sem HTTP/LLM).
- **P2 — API Surface Diff:** entregue (exports + contrato API/UI de membros/parâmetros/retorno/union/enum no `check`, proporcional ao risco/Tier S).
- **P3 (Ideias selecionadas, preservando KISS):**
  - *Concluído:* *typed outcomes* (`code`/`fixHint`) em `guard-path --json`, `verify-contract --json`, `check --json` e `verify-staged --json`, + `scenarioTrace` fresco no `./aegis status`.
  - *Descartado por KISS (`ZERO-RUNTIME-DEPS`):* servidor MCP/daemon residente, SQLite e RAG vetorial.
  - *Condicional a `S2`:* fusão híbrida determinística `AST + BM25` em JS puro apenas se benchmarks em repos `300+` arquivos comprovarem ganho líquido.
- **D1 — Higiene contínua:** manter `AGENTS.md` enxuto, dependências mínimas e migrar guardrails maduros para regras nativas do linter/compilador.

---

## Referências e Inspirações

- **[DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail):** disciplina *native-first*, reuso e código mínimo suficiente.
- **`andrej-karpathy-skills`:** *Think Before Coding*, *Simplicity First*, *Surgical Changes* e *Goal-Driven Execution*.
