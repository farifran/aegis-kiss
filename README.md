# Aegis KISS

> [!NOTE]
> **Modo atual (*dogfooding* sobre `lib/`):** o núcleo do Aegis está em `lib/` e é auto-vigiado por `.harness/config/project.json` (`"sourceRoots": ["lib"]`) e `ARCHITECTURE.md`, mantendo `src/` vazio para o próximo repositório-alvo.
>
> **Checklist para congelar o Aegis e focar só em `src/`:** quando encerrar as correções no próprio Aegis:
> 1. Coloque o repositório-alvo em `src/` (ou `src/<projeto>/`).
> 2. Atualize `.harness/config/project.json` com `"sourceRoots": ["src"]` (ou `["src/<projeto>"]`), inclua `"lib/"` em `"protectedPaths"` (ou mova `lib/` para `scripts/`, que já é bloqueado por `forbiddenSourceRoots`) para congelar mudanças no Aegis, e ajuste `typecheckCommand` / `lintCommand` / `testCommand`.
> 3. Atualize `ARCHITECTURE.md` com as regras do projeto em `src/` (ou rode `./aegis init`).

**Harness local-first para IDEs com agentes de IA.** Ele realiza uma busca local, determinística e enxuta do repositório para facilitar o trabalho da IA e reduzir alucinações; combina disciplina de execução ([`AGENTS.md`](AGENTS.md)) e restrições técnicas do software ([`ARCHITECTURE.md`](ARCHITECTURE.md)) mantendo o contexto limpo e com menor degradação (*context rot*); e impõe verificações e limites mecânicos locais (0 tokens, milissegundos) para estruturar a colaboração humano–IA em torno de escopo, arquitetura e provas executáveis — preservando a revisão humana como juiz final da lógica.

1. **Antes da IA pensar (`./aegis brief`):** analisa o código via TypeScript Compiler API, injeta integralmente as regras compactas de [`ARCHITECTURE.md`](ARCHITECTURE.md) (1 linha por regra: ex. sem framework, SQLite, bitmask, centavos inteiros, tempo determinístico), captura o commit base (`baseCommitSha`), seleciona apenas os **1–2 arquivos de maior confiança** (teto enxuto de ~12–18 KB com janelas `O(L)` por *prefix-sum*, imports diretos de 1 salto incluindo `paths` do `tsconfig.json`, chamadores semânticos via TypeChecker TS em [`ts_resolver.mjs`](scripts/lib/ts_resolver.mjs), **testes relacionados**, **comandos locais + setup de testes (`vitest.setup.*`/`jest.setup.*`) + prefixo Node detectado**, **varredura AST estrutural** para padrões transversais e lista curta *"Se precisar, olhe também"*) e gera `.harness/runtime/brief.md` compacto, numerado por linha e com isolamento de fences Markdown.
2. **Antes de codar (`./aegis verify-contract`):** valida mecanicamente o contrato curto `.harness/runtime/contract.md` (parser Markdown com cercas e hierarquia, seções obrigatórias, fronteira unificada sobre as raízes de produto sem arquivos fora de `src/` nem diretórios genéricos, regras `hard` de `ARCHITECTURE.md` como `DETERMINISTIC-TIME`, zero pendências sem falsos positivos em `"todo"` do português, cenários `Dado / Quando / Então` não vazios com **ID único numérico `AC-1..N` obrigatório por cenário** em `## Casos de prova`, existência física de `path:Ln-Lm`, presença do símbolo citado na linha e **avisos *pre-flight* não bloqueantes** para `[novo]` em arquivo já existente e para ausência de teste listado em repos com diretório separado de testes). A IA auto-valida rascunhos com `--dry-run` (sem gravar selo); o humano aprova rodando `./aegis verify-contract` (sem `--dry-run`), gravando o selo `.harness/runtime/contract-verified.json` ancorado ao `baseCommitSha` e exigido pelo `./aegis guard-path`.
3. **Depois da implementação autorizada (`./aegis check`):** vigia o escopo git **ancorado em `baseCommitSha`** (bloqueando commits antecipados fora da fronteira, `amend`/`rebase` pós-selo, zero alterações sob contrato ativo, symlinks, renames e exclusão de testes alheios), aplica **Diff-Guard via parser oficial TypeScript** nas linhas adicionadas de produção (bloqueando `/* eslint-disable */`, `// eslint-disable-next-line` sem regra nomeada, `@ts-ignore`, `@ts-nocheck` e `@ts-expect-error` sem justificativa `>= 8` chars, sem falsos positivos em *template literals* multi-linha ou *regex literals*), roda `tsc --noEmit` (com fallback para `tsconfig.app.json`), `eslint` unificado JS/TS (incluindo `Date.now()`, `new Date()`, `Date()`, `performance.now()`, `Math.random()` e duplo cast `as ... as ...`) — **inclusive em modo *diff-aware* (`eslint_diff`) nas linhas adicionadas e arquivos novos quando o projeto delega `lintCommand`** —, verificações estáticas puras em Node/AST (imports não declarados inclusive em projetos 0-deps + scanner de segredos em arquivos de texto de produção), executa a suíte de testes com relatório estruturado (`node --test` com reporter ESM oficial, Vitest/Jest nativo ou `testReportFile`), bloqueia `.only` em toda a suíte, bloqueia arquivos fantasmas, `skip`/`todo`, testes ocos, tautologias literais e **tautologias de mesma referência pura** (`expect(x).toBe(x)` preservando chamadas determinísticas `expect(fn()).toBe(fn())` e negações `.not`), e exige **1 caso folha aprovado distinto por `AC-1..N`** nos arquivos de teste modificados.

---

## Governança em 3 Camadas (`AGENTS.md` + `ARCHITECTURE.md` + Harness)

Em vez de misturar postura do agente, regras de arquitetura do software e comandos de build em um único arquivo gigante (`.cursorrules` / `CLAUDE.md`) e torcer para o modelo se auto-regular, o Aegis separa a governança em **3 camadas complementares**:

| Camada | Arquivo / Superfície | Papel no Sistema | Inspiração |
| :--- | :--- | :--- | :--- |
| **1. Disciplina Cognitiva** | [`AGENTS.md`](AGENTS.md) | Governa *como* a IA pensa e age (sem repetir o que a máquina já bloqueia): ler `brief.md`, escada de decisão PonyTail (*YAGNI → reuso → stdlib/nativo → mínimo*), mudanças cirúrgicas, evidência sobre suposição, perguntar só lacunas materiais e provas falsificáveis. | `andrej-karpathy-skills` + [DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail) |
| **2. Restrições do Software** | [`ARCHITECTURE.md`](ARCHITECTURE.md) | Define *o que este projeto específico permite, exige ou proíbe* (`hard` vs. `default`): ex. sem framework / native-first, SQLite, bitmask, centavos inteiros, imutabilidade, tempo determinístico. Lido dinamicamente pelo `./aegis brief` sem espelho JSON. | [DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail) (*native-first*, reuso, zero sobre-engenharia, código mínimo suficiente) |
| **3. Verificação Mecânica** | `./aegis` + [`eslint.config.js`](eslint.config.js) | Impõe de forma determinística (0 tokens) o que texto de prompt sozinho não garante: contexto AST exato, bloqueio *fail-closed* de edição fora de `src/`, `tsc`, `eslint` type-aware, checagem AST de imports/segredos e vínculo obrigatório contrato ↔ testes ativos (`AC-1..N`). | Análise estática local + fronteira de execução |

### Por que essa separação funciona melhor na IDE

- **Prompts menores e melhor aproveitamento de KV-Cache:** [`AGENTS.md`](AGENTS.md) permanece enxuto (21 linhas / 340 palavras, sem persona genérica nem ruído de regras já mecânicas) e invariante entre tarefas, maximizando cache de prefixo na IDE; o contexto específico de `src/` e as regras pertinentes de [`ARCHITECTURE.md`](ARCHITECTURE.md) entram sob demanda no `brief.md`.
- **Regras do projeto compactas, portáveis e sempre presentes:** [`ARCHITECTURE.md`](ARCHITECTURE.md) usa formato telegráfico de 1 linha por regra (`- \`ID\` [hard|default] [forbid: ...]: regra`, teto ~10 regras / ~300 tokens), injetando **100%** das restrições do software no `brief.md` sem heurística nem falsos negativos. Um bloco `<!-- ... -->` no topo documenta o guia de estrutura para troca de projeto e é removido pelo parser (0 tokens no `brief.md`). Regras `hard` impedem violações silenciosas (e podem declarar `[forbid: ...]` cobrados no `verify-contract`); regras `default` abrem deliberação explícita com o humano quando a demanda pede exceção.
- **Fim da auto-regulação cega:** diretrizes como *Karpathy* e *PonyTail* melhoram muito o raciocínio do modelo, mas em prompt puro continuam probabilísticas. O harness fecha o ciclo cobrando mecanicamente escopo (`git status`), análise estática (`tsc` + `eslint` + AST) e provas executáveis (`src/**/*.test.*`).
- **Workflow objetivo para o desenvolvedor:** além de impor limites à IA, o fluxo (`brief` → contrato curto → `check`) estrutura como o dev conduz o agente — trocando tentativa e erro (*vibe coding*) por deliberação explícita de ambiguidades antes do código e liberando a revisão humana do trabalho mecânico para focar apenas em design e lógica de negócio.
- **Portabilidade entre projetos e IDEs (em evolução):** [`AGENTS.md`](AGENTS.md) e o CLI operam de forma agnóstica à IDE, separando as regras do produto em [`ARCHITECTURE.md`](ARCHITECTURE.md) (com guia de portabilidade embutido) e a configuração em `.harness/config/project.json`. Hoje o harness ainda roda acoplado ao repositório; a meta de distribuição é empacotá-lo como ferramenta instalável (CLI reutilizável entre repositórios sem copiar `scripts/`).

---

## Fluxo na IDE (4 Passos)

```bash
# 1. Gerar briefing compacto e numerado do código local + lente de ARCHITECTURE.md (0 tokens)
./aegis brief "Sua demanda em linguagem natural"
# opcional: priorizar arquivos conhecidos no brief (0 tokens de busca)
./aegis brief --files src/a.ts,src/b.ts "Sua demanda"
# ou a partir de uma issue do GitHub / arquivo local:
./aegis --issue 42
./aegis --issue caminho/para/issue.md

# 2. Na IDE: o agente lê .harness/runtime/brief.md, pergunta apenas lacunas
#    materiais ou conflitos arquiteturais (se houver), escreve .harness/runtime/contract.md (~1 página)
#    e auto-valida o rascunho sem gravar o selo:
./aegis verify-contract --dry-run

# 3. Aprovação humana explícita (rodada pelo humano no terminal, nunca auto-carimbada pela IA):
#    grava .harness/runtime/contract-verified.json e destrava guard-path
./aegis verify-contract
# Dica (controle de tokens): se o alinhamento gerou muitos turnos, rode /compact no chat
# (ou abra nova conversa apontando para .harness/runtime/contract.md) antes de implementar.

# 4. Após implementação dos testes + código sob autorização:
./aegis check
```

### Eficiência de Tokens e Controle de Turnos na IDE

Como o custo de uma sessão cresce quadraticamente (`contexto × turnos`), o Aegis reduz idas e vindas concentrando no `brief.md` (a 0 tokens) os fatos determinísticos que mais geram turnos desperdiçados:

- **Comandos locais + setup de testes + prefixo Node no `brief.md`:** `brief_renderer.mjs` reutiliza `project.json` e `describeLocalNodeRuntime()` (`product_checker.mjs`) para entregar `cwd`, `typecheck`, `lint`, `testes`, **setup de testes** (`vitest.setup.*`/`jest.setup.*` quando presente), `protectedPaths` e eventuais flags de runtime (`PATH` para Node `>= 22`, `NODE_OPTIONS="--no-experimental-webstorage"` em Node `>= 25`) já no Turno 1 — evitando leituras de configs e ciclos de depuração de ambiente nos testes focais.
- **Testes relacionados no `brief.md`:** os arquivos de teste correspondentes aos módulos incluídos e aos chamadores AST entram em 1 linha na cobertura (`Testes relacionados`), dispensando `find`/`grep` de testes antes de redigir o contrato.
- **Alinhamento `AC-1..N` sem retrabalho no `--dry-run`:** [`AGENTS.md`](AGENTS.md) e [`contract_verifier.mjs`](scripts/lib/contract_verifier.mjs) alinham explicitamente o formato numérico `AC-1..N`, evitando falhas sintáticas no rascunho do contrato.
- **Contrato selado como checkpoint de contexto (`/compact`):** após `./aegis verify-contract`, `contract.md`, `ARCHITECTURE.md` e `brief.md` estão persistidos em disco. Rodar `/compact` no chat (ou iniciar uma conversa limpa) antes da implementação evita recarregar o contexto exploratório da descoberta durante todos os turnos de edição e testes.
- **Brief intacto em repositórios maiores:** ao gerar `./aegis brief` no terminal (ou com `--files`) e deixar a IA ler `.harness/runtime/brief.md` via leitura de arquivo (em vez de `&& cat` no shell quando o brief ultrapassa ~10 KB), evita-se truncamento de `stdout` no Turno 1 sem sacrificar o teto de evidência de 14 KB.
- **Descoberta complementar isolada e agnóstica à IDE (regra binária por fato observável):** o `./aegis brief` continua sendo a 1ª camada determinística a **0 tokens**; para manter [`AGENTS.md`](AGENTS.md) enxuto e invariante (KV-Cache e portabilidade), caminhos **já listados** no `brief.md` (`Se precisar, olhe também`, `Chamadores`, `Dependências diretas`, `Testes relacionados` ou janela faltante) são lidos diretamente no agente principal (sem *cold-start* nem releitura no `edit_file`), enquanto buscas **fora** dos caminhos listados — incluindo casos de **cobertura parcial** detectados deterministicamente no `brief_renderer.mjs` e silêncio léxico com mapa topográfico (sem scan AST) — são delegadas imediatamente ao subagente somente-leitura da IDE em modelo leve (ex.: `research` no Antigravity, `explore` no OpenCode), pedindo apenas `path:Ln-Lm`, símbolos e causa raiz antes de redigir `contract.md`.

### Modo rápido, hooks de IDE (`--json`), modelo de ameaça e outros comandos

```bash
# Modo rápido para bugs triviais (trava de escopo em src/ sem precisar de contract.md)
./aegis check --allow src/meu_modulo.ts

# Exceção humana explícita para arquivo fora de src/ (ex.: migration ou package.json)
./aegis check --allow-outside package.json

# Hooks de IDE com saída estruturada (--json preserva Exit 0/1)
./aegis guard-path src/meu_modulo.ts --json
./aegis check --json

# Estado, onboarding, limpeza e ajuda
./aegis init --dry-run  # Inspeciona o repo (0 tokens) e pré-visualiza project.json + ARCHITECTURE.md
./aegis init            # Gera .harness/config/project.json e rascunho de ARCHITECTURE.md sob confirmação
./aegis status          # Estado atual + diagnósticos (node_modules, lintMode, cobertura das regras [hard])
./aegis clean           # Limpa .harness/runtime/ (preserva src/ e .harness/config/)
./aegis help            # Lista opções (--dry-run, --json, --files, --allow, --allow-outside, --skip-diff, --yes)
```

**Integração com hooks de IDE (`PreToolUse` + `Stop`, contrato agnóstico `--json`):**
- **`PreToolUse` (edição de arquivo e `run_command`):** para edição de arquivos, aplica regra híbrida em torno de `./aegis guard-path <alvo> --json` (~40ms) — *fail-closed* dentro das raízes de produto (`resolveSourceRoots`), bloqueando fora delas apenas enquanto `contract.md` estiver ativo e liberando `artifactDirectoryPath`. Para `run_command`, bloqueia mecanicamente `./aegis verify-contract` sem `--dry-run` e escritas diretas em `contract-verified.json` ou `last-check.json` (complementado por guarda universal em `aegis_cli.mjs` que detecta variáveis de sessão de agente em Antigravity, Claude Code, Cursor, Codex CLI, Gemini CLI, OpenCode, Cline, Windsurf e Aider).
- **`Stop` (fim de turno, em vez de `PostToolUse` a cada edição):** dispara `./aegis check --json` automaticamente uma única vez quando `.harness/runtime/contract.md` **e** `.harness/runtime/contract-verified.json` existem — e **pula a reexecução** se `.harness/runtime/last-check.json` já comprovar PASS de um `./aegis check` estrito para o mesmo fingerprint *fail-closed* de `HEAD`, working tree/conteúdo, contrato, selo e configs (evitando rodar testes a cada edição parcial, evitando execução dupla manual + hook e evitando deadlock na pausa de aprovação humana), com proteção anti-loop (`terminationReason === 'NO_TOOL_CALL'`, `!continuationActive`, `!stopHookActive`, `executionNum === 0`). A resolução portável de runtime Node (troca Node embutido `< 22` por Node `>= 22` do `PATH` e aplica `--no-experimental-webstorage` no Node `>= 25`) roda centralizada em `product_checker.mjs` para CLI, scripts NPM e hooks.

Exemplo concreto no **Antigravity** (já incluído em [`.agents/hooks.json`](.agents/hooks.json) + [`.agents/aegis_hook.mjs`](.agents/aegis_hook.mjs)):
```json
{
  "aegis-integrity-gate": {
    "PreToolUse": [
      {
        "matcher": "edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|run_command",
        "hooks": [{ "type": "command", "command": "node ./aegis_hook.mjs", "timeout": 15 }]
      }
    ],
    "Stop": [
      { "type": "command", "command": "node ./aegis_hook.mjs", "timeout": 120 }
    ]
  }
}
```

**Modelo de ameaça (camadas preventiva vs. detetiva):**
- **Controle preventivo (`./aegis guard-path`):** atua nos hooks de ferramentas de edição da IDE (`PreToolUse`), bloqueando *fail-closed* qualquer escrita fora de `.harness/runtime/contract.md` ou dos arquivos autorizados em `contract.md` após o selo humano (`verify-contract` sem `--dry-run`).
- **Controle detetivo (`./aegis check`):** cobre alterações feitas via terminal/shell, `git commit` antecipado, `amend`/`rebase`, supressões cegas no diff (`diff_guard`) e integridade real da suíte de testes após a implementação — devendo rodar antes de encerrar/commitar a entrega (ex.: `Stop` hook ou `git pre-commit`).

*(Opcional — `git pre-commit` hook automático apenas quando houver contrato ativo:)*
```bash
# em .git/hooks/pre-commit:
[ -f .harness/runtime/contract.md ] && ./aegis check
```

*(Opcional — repositórios cuja raiz de código não seja `src/`: o Aegis autodetecta `app/` e `lib/` quando `src/` não existe, ou aceita `AEGIS_SRC_DIRS=src,packages/core/src`, propagando as mesmas raízes para [`eslint.config.js`](eslint.config.js). Projetos com runner wrapper `npm`/`pnpm` podem apontar `testReportFile` em `.harness/config/project.json`. Ao copiar o harness para outro repositório, instale as 5 `devDependencies` do harness: `typescript`, `eslint`, `@eslint/js`, `typescript-eslint` e `tsx`.)*

**Portabilidade de Lint (`lintCommand` vs. [`eslint.config.js`](eslint.config.js)):**
- **Omitir `lintCommand` em `.harness/config/project.json` (recomendado para projetos JS/TS novos ou alinhados):** o `./aegis check` executa diretamente o [`eslint.config.js`](eslint.config.js) universal sobre 100% das raízes de produto (ou você pode estender/reusar suas regras ali).
- **Definir `lintCommand` (recomendado para projetos *brownfield* com ESLint legado ou outra stack):** o `lintCommand` roda o linter próprio do projeto sobre o repositório inteiro, enquanto o Aegis mantém suas regras JS/TS universais ativas em modo *diff-aware* (`eslint_diff`) apenas nas linhas adicionadas e arquivos novos — impedindo regressões (`any`, `Date.now()`, `as ... as ...`, floating promises) sem quebrar na dívida técnica pré-existente.
- **Definir `lintCommand: null`:** desabilita explicitamente o step de lint do projeto (use apenas em repositórios sem linter JS/TS).

---

## Formato Esperado de `.harness/runtime/contract.md`

Um contrato enxuto de ~1 página contendo:
- `## Escopo` (o que entra, o que fica de fora e o que foi podado por KISS)
- `## Arquivos` (caminhos em `src/` autorizados; marque arquivos novos com `[novo]`)
- `## Decisões` (escolhas humanas tomadas, se houve ambiguidade ou exceção arquitetural)
- `## Casos de prova` (ao menos 2 cenários `Dado:` / `Quando:` / `Então:` não vazios **com dois pontos em linhas separadas** cobrindo sucesso e falha/limite, **cada um com seu ID único numérico `AC-1..N`** cobrado 1:1 nos títulos folha aprovados dos testes modificados pelo `./aegis check`):

```markdown
### AC-1: Cenário de sucesso
- Dado: estado inicial válido
- Quando: operação é executada
- Então: resultado observável esperado
```

---

## Estrutura do Projeto

- [`aegis`](aegis) / [`scripts/aegis_cli.mjs`](scripts/aegis_cli.mjs): entrada CLI única e enxuta.
- [`.agents/hooks.json`](.agents/hooks.json) + [`.agents/aegis_hook.mjs`](.agents/aegis_hook.mjs): adaptador nativo (~63 LOC) dos hooks `PreToolUse` (regra híbrida *fail-closed* em edição + bloqueio de auto-carimbo em `run_command`) e `Stop` (anti-deadlock e anti-loop `executionNum > 0`) no Antigravity.
- [`scripts/lib/architecture_rules.mjs`](scripts/lib/architecture_rules.mjs): parser enxuto (~114 LOC) de `ARCHITECTURE.md` (remove `<!-- ... -->` e fences, lê `ID` + `hard|default` + `[forbid: ...]`, e checa violações `hard` com negação ciente de cláusulas no `verify-contract`).
- [`scripts/lib/workspace_skeleton.mjs`](scripts/lib/workspace_skeleton.mjs): extrator AST TypeScript oficial (assinaturas públicas, compactação de `const` gigantes, fonte única de `tsconfig.json` `extends`/`paths`, imports reais, extração oficial de comentários JS/TS `extractJsTsComments`, varredura AST estrutural transversal, linhas de identificadores e auditoria de testes `inspectTestFileAssertions` contra `.only`/`{ only }`, testes ocos e tautologias literais/de mesma referência pura).
- [`scripts/lib/ts_resolver.mjs`](scripts/lib/ts_resolver.mjs): resolvedor semântico in-process via TypeChecker TS sobre arquivos em RAM (elimina homônimos em `directCallers`, resolve aliases/barrels e faz fallback seguro fora de TS).
- [`scripts/lib/workspace_observer.mjs`](scripts/lib/workspace_observer.mjs): varredura segura (anti-symlink real, `protectedPaths` com globs `/*`/`/**`/`*` case-insensitive em macOS/Windows, skip de arquivos `> 256 KB`, multi-raiz `src`/`app`/`lib`, `testReportFile`/`skipSkeleton`), cache de skeleton e validação estrita de digest.
- [`scripts/lib/source_evidence.mjs`](scripts/lib/source_evidence.mjs): seleção enxuta dos 1–2 arquivos de maior afinidade AST (teto de 14 KB de código, ponte genérica PT→EN embutida sem arquivo de léxico externo, grafo 1-hop direto via AST e janelamento `O(L)` por *prefix-sum*).
- [`scripts/lib/topography.mjs`](scripts/lib/topography.mjs): mapa topográfico compacto (`<= 150` símbolos, ordenado por tipo `FUNCTION → CLASS → CONST`) sob silêncio léxico em repositórios grandes.
- [`scripts/lib/brief_renderer.mjs`](scripts/lib/brief_renderer.mjs): cobertura de evidência com contagem de linhas (`NL`), lente arquitetural, **testes relacionados**, **comandos locais + setup de testes + prefixo Node detectado**, 1-hop imports (incluindo `tsconfig.json` `paths`), chamadores semânticos com distribuição *round-robin*, varredura AST estrutural e renderização numerada de `brief.md` com cercas Markdown dinâmicas.
- [`scripts/lib/contract_verifier.mjs`](scripts/lib/contract_verifier.mjs): verificação mecânica de `contract.md` (parser Markdown com cercas e hierarquia, referências `path:Ln-Lm`, símbolos nas linhas citadas, fronteira de governança, regras `hard`, `AC-1..N` obrigatório por cenário, avisos *pre-flight* de `[novo]` existente / testes em diretório separado e selo unificado `validateContractStamp` com `baseCommitSha`).
- [`scripts/lib/contract_reviewer.mjs`](scripts/lib/contract_reviewer.mjs): revisão multiagente consultiva (`./aegis review-contract`, Caminho A / `S4` pré-selo) com 3 auditores paralelos ancorados nos arquivos reais de `## Arquivos` (`Arquitetura & Escopo`, `Código Real & Casos de Borda`, `Falsificabilidade AC-1..N`), trava anti-cascata por ciclo de brief (`cycleKey` em `.harness/runtime/contract-reviewed.json`, teto de 1 revisão automática por ciclo + `--force` explícito), disparo automático opt-in no `./aegis verify-contract --dry-run` (universal para qualquer IDE) e no `Stop` hook pré-selo de [`.agents/aegis_hook.mjs`](.agents/aegis_hook.mjs), sem nunca persistir chaves de API no repositório. *(Atualmente desativado via `"enabled": false` em `.harness/config/project.json` durante validação do agente `reviewer` no OpenCode — ver nota de remoção em `S4`.)*
- [`scripts/lib/node_test_reporter.mjs`](scripts/lib/node_test_reporter.mjs): custom reporter ESM oficial (~23 LOC) para `node --test` emitindo `aegis.test_report.v1` com normalização de `file://` (Node 20+), isolamento por arquivo e filtragem de nós folha.
- [`scripts/lib/path_guard.mjs`](scripts/lib/path_guard.mjs): validador *fail-closed* e anti-symlink para hooks de pré-edição de IDEs (`./aegis guard-path [--json]`).
- [`scripts/lib/project_onboarding.mjs`](scripts/lib/project_onboarding.mjs): onboarding determinístico (`./aegis init`) e diagnósticos pré-voo em `./aegis status` (cobertura mecânica de regras `[hard]`, `lintMode`, runner e dependências).
- [`scripts/lib/product_checker.mjs`](scripts/lib/product_checker.mjs) + [`eslint.config.js`](eslint.config.js): verificação pós-implementação (escopo git ancorado em `baseCommitSha` via `parseGitNameStatusZ`, `diff_guard` via parser oficial TS, resolução portável de runtime Node `buildChildNodeEnv`/`describeLocalNodeRuntime`, `tsc` com fallback `tsconfig.app.json`, `eslint` unificado JS/TS + `eslint_diff`, checagem AST de imports/segredos e verdade do runner de testes + bloqueio de `.only`, ocos e tautologias).
- [`benchmarks/discovery/adversarial.mjs`](benchmarks/discovery/adversarial.mjs) + [`benchmarks/discovery/run.mjs`](benchmarks/discovery/run.mjs) + [`benchmarks/discovery/holdout_aegis.mjs`](benchmarks/discovery/holdout_aegis.mjs) + [`benchmarks/discovery/complex.mjs`](benchmarks/discovery/complex.mjs): suítes de benchmark empírico do discovery (20 demandas adversariais, 12 demandas de chamadores/homônimos/barrels, 12 holdouts fora da amostra em `scripts/` e 5 demandas multi-camada de alta complexidade).

## Benchmarks Empíricos, Subagente Colaborativo e Custos (`2026-12-06`)

### 1. O que o `./aegis brief` entrega localmente a `$0,00` (0 tokens LLM)

| Suíte / Escopo | Latência média | Cobertura Top-2 (`Hit@Top`) | Alcance (`next` / `callers` / `topography`) | Silêncio em vagas |
| :--- | ---: | :--- | :--- | :--- |
| **[`adversarial.mjs`](benchmarks/discovery/adversarial.mjs)** (`src/askesis/`, 128 arq.) | `177 ms` | **88% (14/16)** (`50%` `ExactAll`, `14 KB` médios) | **100% (16/16)** na topografia (`5,2 KB`) | **100% (3/3, `0 B`)** + `1/1` scan AST |
| **[`run.mjs`](benchmarks/discovery/run.mjs)** (`src/askesis/`, 12 teorias T1–T10) | `177 ms` | Precisão `0.80` (`0` proibidos) | `14/17` chamadores TS (`0` homônimos falsos) | `100%` silêncio limpo (`T2`/`T10`) |
| **[`holdout_aegis.mjs`](benchmarks/discovery/holdout_aegis.mjs)** (`scripts/`, 19 arq., não-calibrado) | `105 ms` | **25% (2/8)** (`2` exatos + `2` em `next`) | `4/8` `MISS` em topografia (`1,3 KB`) → **100%** com `research` | **100% (3/3, `0 B`)** + `1/1` scan AST |
| **[`complex.mjs`](benchmarks/discovery/complex.mjs)** (`src/askesis/`, 5 cadeias 3–4 saltos) | `159–458 ms` | `X1–X4`: âncoras no Top-2 · `X6`: topografia | `X1` (`4/5`), `X2` (`3/5`), `X3` (`4/4`), `X4` (`4/4`) alcançáveis | Reduz busca cega em 4/5 cadeias |

### 2. Comparativo controlado com e sem subagente (`A4`, 3 fechados + 2 open-weight — `2026-12-06`)

> **Por que usar subagente mesmo com o mesmo modelo:** todo subagente (`invoke_subagent`) abre uma **janela limpa e isolada**, sem herdar o histórico do pai (a janela pertence à sessão, não ao modelo). Isso impede que leituras exploratórias descartadas inflem o histórico do pai (`284k` tokens em nossa sessão) e preserva o KV-Cache principal (trocar de modelo *na mesma conversa* gerou *cache miss* de `284.207` tokens).

Tarifas oficiais de referência (`2026-12-06`, por 1M tokens — entrada / *cache read* / saída):
- **Fechados:** `Gemini 4 Neon` (`$3,00 / — / $15,00`) · `Muse Ember 1.0` (`$0,10 / $0,004 / $0,50`, até 200k) · `GPT-6 Luna` (`$0,10 / $0,01 / $0,50`, até 272k).
- **Open-weight:** `DeepSeek V4.1 Flash 1017` (`$0,12 / $0,0024 / $0,48`) · `GLM-5.3-Flash` (`$0,15 / $0,03 / $0,50`).

| Arquitetura testada em `A4` (*silêncio léxico com topografia*) | Tipo | Duração | Custo (`US$`) | Janela do pai | Conclusão prática |
| :--- | :--- | ---: | ---: | :--- | :--- |
| **`Neon Low` sozinho** (sem subagente) | Fechado | **`~2 s`** | `$0.0288` *(+ cache `284k`)* | Acumula leituras | Imbatível quando o brief já acerta o arquivo (`nextCandidates`); em silêncio léxico enganoso (`A4`) tende a exigir turnos extras sobre `284k` |
| **`Neon Low` em ambos** (`research` `inherit` + pai) | Fechado | **`25 s`** | `$0.0981` *(+ cache `38,5k`)* + pai | **Limpa** | **Melhor equilíbrio interativo no Antigravity:** descartou `rotary.ts` (idioma) e achou `render/calendar.ts` + `listeners/calendar.ts` em `8` calls |
| **`Muse Ember 1.0 (max)` em ambos** (`research` + pai) | Fechado | **`18 s`** (`11,1 s` + `6,9 s`) | **`$0.00450`** (`$0.00291` + `$0.00159`) | **Limpa** (`644` in) | **Mais rápido + barato ponta-a-ponta:** `verify-contract` **PASS de primeira**; achou `renderCalendar` (`replaceChildren`), mas não checou chamadores de `rotary.ts` |
| **`Muse Ember 1.0 (max)` no `research` + `Neon Low` no pai** | Híbrido | **`11,1 s`** + `~2 s` | **`$0.00291`** + pai | **Limpa** | **Melhor velocidade + custo no `research`:** 2,25x mais rápido e ~34x mais barato que `Neon Low` na busca, deixando o refino arquitetural para o `Neon Low` |
| **`GPT-6 Luna (max)` em ambos** (`research` + pai) | Fechado | `124,1 s` (`105 s` + `19,1 s`) | **`$0.01013`** (`$0.00854` + `$0.00159`) | **Limpa** (`561` in) | **Contrato mais cirúrgico (PonyTail):** único `verify-contract` **PASS com `0` erros e `0` avisos**; descartou `rotary.ts`/`dom.ts` e isolou `calendarVisuals` sujo vs. limpo |
| **`GPT-6 Luna (max)` no `research` + `Neon Low` no pai** | Híbrido | `105 s` + `~2 s` | **`$0.00854`** + pai (`~561` in) | **Limpa** | **Máxima precisão cirúrgica no `research` (~11,5x abaixo do `Neon Low`)** + execução agêntica do `Neon Low` no pai; trade-off de latência (`105 s`) |
| **`DeepSeek 1017 (max)` em ambos** (`research` + pai) | Open | `123,5 s` | **`$0.00823`** (`$0.00695` + `$0.00128`) | **Limpa** (`1,3k` in) | **Máxima profundidade open-weight:** descartou `rotary.ts`, mapeou 8 gatilhos de `calendarVisuals` e gerou contrato sólido (porém ~10x mais lento que `Muse Ember`) |
| **`DeepSeek 1017 (max)` no `research` + `Neon Low` no pai** | Híbrido | `105 s` + `~2 s` | **`$0.00695`** + pai | **Limpa** | **Melhor profundidade open-weight + custo (sem pressa):** qualidade nível frontier na busca por 0,7 centavo + execução agêntica do `Neon Low` no pai |
| **`GLM-5.3-Flash (max)` no `research` / ambos** | Open | `33,7 s` + `15,2 s` | `$0.00702` + `$0.00155` | **Limpa** | Leu `8` arquivos reais (`12` calls), mas estourou o teto de turnos sem emitir resumo final; no pai **recusou alucinar** (contrato bloqueado pelo `verify-contract`) |

#### Teste de alta complexidade (`X1`, 4–5 elos: worker → RPC → cloud → merge + modal morto) com `Neon Low` no pai

| `research` em `X1` (+ `Neon Low` no pai) | Duração | Turnos / Calls | Tokens (`in` / `cache` / `out`) | Custo `research` | Qualidade verificada em disco |
| :--- | ---: | ---: | ---: | ---: | :--- |
| **`Muse Ember 1.0 (max)`** + `Neon Low` | **`73,8 s`** | `5` / **`12` calls** (`8` arq.) | `23.624` / `60.752` / `4.363` | **`$0.00479`** | **Vencedor em `X1`:** 1,8x mais rápido e 2,25x mais barato; refutou a premissa (gravação é pós-modal), achou `dedupModal.ts` morto (`cloud.ts:L19`) e ainda apontou risco real de edições *durante* o modal (`state.ts:L307-326`) |
| **`GPT-6 Luna (max)`** + `Neon Low` | `132,8 s` | `6` / `33` calls | `36.871` / `95.513` / `12.255` | `$0.01077` | **Igualmente exato e mais exaustivo** (checou até `build.js:96-104` e `updateHashCache: false`), mas usou 2,75x mais calls e 1,8x mais tempo |
| *(Referência)* `Flash-Lite` (`X1-Single`) | `16,0 s` | `25` / `12` calls (`1` arq.) | `55.339` / `109.587` / `1.061` | `$0.02250` | **Falhou:** parou em `cloud.ts` (1 de 4 elos) sem ler worker, merge nem modal |

**Conclusões essenciais para operar o Aegis:**
1. **`./aegis brief` (`$0,00`) vem sempre primeiro:** resolve a maioria dos casos diretos e evita *cold-start* de subagente quando `Se precisar, olhe também` ou scan AST já apontam o alvo.
2. **Subagente apenas em silêncio léxico / topografia:** em [AGENTS.md](AGENTS.md) a cláusula de 1 linha elimina o atrito de subagentes com `brief`/`contract`. Os 5 modelos mostram trade-offs claros: `Muse Ember 1.0 (max)` lidera em **velocidade + custo** (`11 s`, `$0.0029`), `GPT-6 Luna (max)` lidera em **precisão cirúrgica de contrato** (`0` erros / `0` avisos, `$0.0101`, `105 s`), `DeepSeek 1017 (max)` lidera em **profundidade open-weight** (`$0.0070`, `105 s`), `Neon Low` lidera em **equilíbrio interativo nativo no Antigravity** (`25 s`), e `GLM-5.3-Flash (max)` destacou disciplina anti-alucinação no pai.
3. **Rede de segurança obrigatória:** `./aegis verify-contract` + `./aegis check` garantem mecanicamente que nenhum caminho, faixa `path:Ln-Lm`, contrato incompleto ou símbolo alucinado passe para o código, independente do modelo (aberto ou fechado).

## Scripts NPM

```bash
npm test                        # Suíte de testes isolados do harness (skeleton, ts-resolver, intake, discovery, guard e CLI)
npm run aegis:bench:discovery   # Benchmark empírico do discovery (20 demandas reais sem nome de arquivo sobre src/askesis)
npm run aegis:bench:complex     # Benchmark de 5 cadeias multi-camada de alta complexidade sobre src/askesis
npm run aegis:lint              # ESLint no harness e raízes configuradas
npm run aegis:verify-structure  # lint + check --skip-diff (tsc + verificações estáticas AST sobre src/)
npm run aegis:check             # Atalho para ./aegis check
```

## Notas de Manutenção e Simplificação Futura (Backlog)

- **S1 — Distribuição instalável e `./aegis init --ide` (portabilidade + adaptadores por IDE):** empacotar o Aegis como CLI instalável (`npm`/`npx`) que entra no repositório do produto, autodetectando `package.json` (`vitest`/`jest`/`node --test`, `typecheck`, `lint`, `protectedPaths` e `testReportFile`) para gerar `.harness/config/project.json` sem copiar `scripts/` nem rodar `npm install` por conta própria (emitindo aviso *pre-flight* de 1 linha se `node_modules` estiver ausente). Como próxima automação de maior valor: `./aegis init --ide <antigravity|claude|cursor|opencode>` detectar a IDE (via marcadores no workspace, ambiente ou flag explícita, já que `process.env` costuma estar ausente quando o humano roda o CLI no terminal) e gerar automaticamente os adaptadores finos de hook equivalentes — `.agents/hooks.json` (Antigravity), `.claude/settings.json` (Claude Code), `.cursor/hooks.json` (Cursor) e plugin `opencode.json` (OpenCode) — apontando para `./aegis guard-path --json`, `./aegis review-contract --json` e `./aegis check --json`, mantendo [`AGENTS.md`](AGENTS.md) e o core do CLI 100% agnósticos à IDE.
- **S2 — Calibração conservadora e evolução medida do discovery (`source_evidence.mjs`, medido via `npm run aegis:bench:discovery` + `benchmarks/discovery/run.mjs`):** calibração conservadora (pular *barrel facades*, restringir prefixo de 4 letras contra falsos cognatos como `move`/`moveis`, diferenciar símbolos exportados de internos e exigir definição específica/colaborador forte em Pick #1/#2) derrubou o ruído no benchmark de 20 demandas sem nome de arquivo em `src/askesis` (128 arquivos) de **61% (302 KB, era pesada `6f6258c` com `lexicon.json`) → 33% (46 KB, pré-calibração) → 16% (16 KB)**, elevou a precisão de **38% → 59% → 78%** mantendo **88% Hit@Top2 (14/16)**, reduziu o brief médio de **41.1 KB → 13.0 KB (-68%)** e atingiu **100% (3/3, 0 KB de lixo)** de silêncio léxico limpo em demandas vagas. Próximo passo só se necessário: replicar o benchmark em um segundo repositório maior (300+ arquivos) antes de decidir qualquer nova heurística ou poda adicional.
- **S3 — Modularização da suíte de testes do harness (`scripts/substrates/test/test_discovery_and_cli.mjs`):** não afeta o runtime nem o contexto da IDE (usado apenas em `npm test`), mas acumulou ~2.160 LOC em um único script sequencial com boilerplate repetido (`mkdtempSync`/`rmSync`, `cpSync`, `git init`). Quando voltar a evoluir o harness, extrair um `_helpers.mjs` enxuto (`withTempRepo`, `initGitRepo`, `copyHarness`, `humanEnvFor`), dividir por domínio em 4 arquivos (~350–500 LOC cada: `test_discovery_brief`, `test_contract_and_guards`, `test_product_checker`, `test_cli_e2e`) preservando todas as asserções e executar via `node --test` nativo (0 deps, execução paralela e isolamento por caso).
- **S4 — Subagente `reviewer` / `auditor` (somente-leitura, pré-selo `S4.1` e pré-`check` `S4.2`, complementar ao `research`):**
  1. **Validação ativa via agente dedicado `reviewer` no OpenCode (`opencode/muse-ember-1.0#max`, somente-leitura com `read`/`grep`/`glob` + `git diff`/`show`/`status`/`log`):** em benchmark controlado (`2026-12-08`, mesmo modelo `muse-ember-1.0` `max`), 1 agente `reviewer` estruturado nos 3 eixos superou o CLI HTTP em cobertura (**5/5** vs. **4/5**, pegando chamadores reais fora de `## Arquivos` como `.agents/aegis_hook.mjs` e testes `> 12 KB`) e em custo (**`$0.00565`** em `20,4 s` vs. **`$0.00824`** em `16,4 s` no CLI HTTP), além de cobrir **`S4.2` (pré-`check` sobre `git diff` + testes + chamadores)** sem adicionar cliente LLM ao harness. O disparo mecânico offline fica isolado no adaptador da IDE ([`.agents/aegis_hook.mjs`](.agents/aegis_hook.mjs), `Stop` hook), garantindo a execução da skill `opencode-reviewer` uma vez no turno de criação/edição do contrato (`S4.1`) e após `./aegis check` verde em edições de código (`S4.2`), respeitando `--skip-review`.
  2. **Legado em pausa (`./aegis review-contract` + `contract_reviewer.mjs`):** mantido temporariamente com `"contractReview": { "enabled": false }` em `.harness/config/project.json`. **Plano de remoção:** caso o agente `reviewer` no OpenCode (acionado pela skill global `opencode-reviewer`) funcione sem novidades/regressões no uso real, remover `lib/lib/contract_reviewer.mjs`, `lib/substrates/test/test_contract_reviewer.test.mjs` e as referências associadas em `lib/aegis_cli.mjs`, `lib/lib/workspace_observer.mjs`, `lib/lib/project_onboarding.mjs`, `lib/substrates/test/test_discovery_and_cli.test.mjs`, `.agents/aegis_hook.mjs`, `.harness/config/project.json`, `package.json` e `README.md`, mantendo o núcleo do Aegis 100% livre de cliente HTTP/LLM.
  Complementa o `research` (descoberta pré-contrato via `explore`) sem tocar em `guard-path` nem acoplar o core do Aegis a uma IDE específica.
- **P2 (Opcional pós-benchmark) — API Surface Diff:** comparar assinaturas públicas exportadas antes/depois via `workspace_skeleton.mjs` para sinalizar quebras de contrato de API no `./aegis check` sem custo de tokens, condicionado à utilidade comprovada em uso real.
- **P3 (Análise futura de factibilidade vs. ganho) — Ideias selecionadas de [`parallax-labs/context-harness`](https://github.com/parallax-labs/context-harness):** avaliar custo KISS vs. ganho real em três frentes, mantendo explicitamente fora do escopo embeddings vetoriais/RAG pesado, SQLite/Rust daemon e runtime próprio de agentes/Lua:
  1. *Typed outcomes* uniformes em `verify-contract --json` / `check --json` (alinhados ao padrão `code`/`fixHint` de `guard-path`) + checkpoint de progresso por `AC-1..N` no `./aegis status` para retomada conservadora pós-`/compact` ou reinício de sessão.
  2. Servidor MCP stdio opcional e *workspace-scoped* (condicionado a `S1`) para consultas AST sob demanda (`TypeChecker` aquecido em memória para janelas/chamadores fora do Top-2 e checks `--dry-run`, nunca expondo a selagem humana `verify-contract`).
  3. Fusão híbrida determinística `AST + BM25` em JS puro (condicionada a `S2`, apenas se benchmarks em repositórios `300+` arquivos, docs/ADRs ou stacks não-TS indicarem ganho líquido sobre o discovery AST atual).
- **D1 — Limpeza e higiene contínua de governança:** manter `AGENTS.md` enxuto (baixo custo de prefixo/KV-Cache), preservar dependências mínimas de dev no harness (`typescript`, `eslint`, `tsx`) e revisar periodicamente se algum guardrail do projeto real já pode migrar para regra nativa do linter/compilador.

---

## Referências e Inspirações

- **[DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail):** disciplina *native-first*, reuso do código/stdlib existente e código mínimo suficiente refletida em [`ARCHITECTURE.md`](ARCHITECTURE.md) e nas regras AST.
- **`andrej-karpathy-skills`:** princípios pragmáticos de engenharia com LLMs (*Think Before Coding*, *Simplicity First*, *Surgical Changes* e *Goal-Driven Execution*) refletidos em [`AGENTS.md`](AGENTS.md) e verificados mecanicamente pelo harness.
