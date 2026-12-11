# Aegis KISS

> [!NOTE]
> **Modo atual (*dogfooding* sobre `lib/`):** o núcleo do Aegis está em `lib/` e é auto-vigiado por `.harness/config/project.json` (`"sourceRoots": ["lib"]`) e `ARCHITECTURE.md`, sem `src/` neste repositório.
>
> **Checklist para congelar o Aegis e focar só em `src/`:** quando encerrar as correções no próprio Aegis:
> 1. Coloque o repositório-alvo em `src/` (ou `src/<projeto>/`).
> 2. Atualize `.harness/config/project.json` com `"sourceRoots": ["src"]` (ou `["src/<projeto>"]`), inclua `"lib/"` em `"protectedPaths"` (ou mova `lib/` para `scripts/`, que já é bloqueado por `forbiddenSourceRoots`) para congelar mudanças no Aegis, e ajuste `typecheckCommand` / `lintCommand` / `testCommand`.
> 3. Atualize `ARCHITECTURE.md` com as regras do projeto em `src/` (ou rode `./aegis init`).

**Harness local-first para IDEs com agentes de IA.** Ele realiza uma busca local, determinística e enxuta do repositório para facilitar o trabalho da IA e reduzir alucinações; combina disciplina de execução ([`AGENTS.md`](AGENTS.md)) e restrições técnicas do software ([`ARCHITECTURE.md`](ARCHITECTURE.md)) mantendo o contexto limpo e com menor degradação (*context rot*); e impõe verificações e limites mecânicos locais (0 tokens, milissegundos) para estruturar a colaboração humano–IA em torno de escopo, arquitetura e provas executáveis — preservando a revisão humana como juiz final da lógica.


## Instalação (pré-1.0, tarball)

Requer Node >= 22 e git. A partir de um tarball local:

```bash
# projeto Node/TypeScript
npm i -D ./farifran-aegis-0.1.0.tgz && npx aegis init --yes
# projeto Python (sem criar package.json no repo)
npm exec --yes --package=./farifran-aegis-0.1.0.tgz -- aegis init --yes
```

`init` é idempotente: gera `.harness/config/project.json`, rascunho de
`ARCHITECTURE.md`, bloco marcado em `AGENTS.md` e `.harness/runtime/` no
`.gitignore`, sem sobrescrever arquivos existentes (`--force` explícito).
A instalação é pensada para o agente da IDE: `aegis init --dry-run --json`
emite o plano e `questions` de intenção (dados, dependências, fronteiras)
quando ainda não há `ARCHITECTURE.md`; o agente pergunta no chat
(ask-questions) e grava com `aegis init --yes --answers respostas.json`,
gerando as regras correspondentes de forma determinística. Sem `--yes`, o
`init` só mostra o preview e sai — no terminal, o humano lê e roda `--yes`.
O `init` também detecta a IDE operando (marcadores como `.opencode/` e
`.agents/`, ou ambiente; `--ide <nome>` declara explicitamente e vence) e
instala só o adaptador dela como shim fino para o pacote em `node_modules`
(plugin OpenCode ou hooks Antigravity), sem sobrescrever existente sem
`--force`. IDE desconhecida/ambígua ou sem adaptador documentado
(Claude/Cursor): nenhum adaptador, aviso claro, e o `init` segue.
`--git-hook` instala um pre-commit de `verify-staged` se ainda não existir.
Entorno desatualizado detectável localmente (Node <22, bloco do AGENTS.md
antigo/ausente, `project.json` sem `sourceRoots`, adaptador shim defasado,
git hook ausente) aparece como recomendação de atualização no preview do
`init` e nos diagnósticos do `status` — nunca atualização automática.
Resumo em inglês: [README.en.md](README.en.md). Contrato de risco alto:
orientação adversarial/mutation em
[docs/contrato-risco-alto.md](docs/contrato-risco-alto.md); reviewer externo
opcional (OpenAI-compatível/Ollama, fora do core) em
`tools/external-reviewer.mjs`. `aegis report` resume HEAD + carimbos após o
commit; `aegis check --targeted` roda só testes afetados pelo diff, declara
os pulados e não grava carimbo. Licença: Apache-2.0 ([LICENSE](LICENSE)).

## Por que o Aegis faz sentido

O Discovery não compete com a busca da IDE em velocidade — a IDE tem índice vivo
em memória e injeta contexto antes do primeiro turno. Ele compete em **confiança
sobre o contexto entregue**: teto de evidência (8 KB), estado explícito de
incerteza (`CANDIDATES`/`UNKNOWN`/`INCOMPLETE`/`NOT_APPLICABLE`), exclusões da
demanda respeitadas, regras de arquitetura sempre presentes e resultado
reproduzível para a mesma demanda. A IDE otimiza encontrar; o Aegis otimiza saber
quanto confiar no que foi encontrado — e limitar o custo disso.

Quando o alvo já é conhecido ou a tarefa é trivial, o Aegis se retira: o hook não
injeta brief se a demanda nomeia um arquivo existente, e `check --allow` dispensa
contrato/selo. O custo fixo do fluxo (brief, contrato, gates) só se paga quando há
exploração ou risco a evitar; em tarefa pequena e bem especificada, ele perde para
o agente direto — sem promessa de economia universal de tokens.

Modelos avançados compensam sozinhos (janela enorme, exploração boa, pouca deriva)
e apreciam menos esse seguro. Modelos locais menores ou baratos se beneficiam
mais: o harness empresta a disciplina que eles não têm — brief com teto para
janela curta, guard contra deriva de escopo, bloqueio de teste oco/skip e
contrato selado contra perda de contexto entre sessões. Há um piso de capacidade:
abaixo dele, o próprio fluxo vira peso.

Foco de linguagens: **TypeScript/JavaScript e Python**, com análise profunda nas
duas e degradação declarada nas demais.

1. **Antes da IA pensar (`./aegis brief`):** analisa o código via TypeScript Compiler API, injeta integralmente as regras compactas de [`ARCHITECTURE.md`](ARCHITECTURE.md) (1 linha por regra: ex. sem framework, SQLite, bitmask, centavos inteiros, tempo determinístico), captura o commit base (`baseCommitSha`), seleciona apenas os **1–2 arquivos de maior confiança** (teto de evidência de 8 KB com janelas `O(L)` por *prefix-sum*, imports diretos de 1 salto incluindo `paths` do `tsconfig.json`, chamadores semânticos via TypeChecker TS em [`ts_resolver.mjs`](lib/lib/ts_resolver.mjs), **testes relacionados**, **comandos locais + setup de testes (`vitest.setup.*`/`jest.setup.*`) + prefixo Node detectado**, **varredura AST estrutural** para padrões transversais e lista curta *"Se precisar, olhe também"*) e gera `.harness/runtime/brief.md` compacto, numerado por linha e com isolamento de fences Markdown. O brief declara o estado do Discovery (`CANDIDATES`, `UNKNOWN`, `INCOMPLETE` ou `NOT_APPLICABLE`), motivos e até 12 candidatos com papel e âncoras; caminhos do brief anterior são apenas considerados, sem alterar score ou seleção. Sem definição específica, um candidato com ao menos quatro termos e score forte pode entrar como sonda de até 2 KB; símbolos explícitos em arquivos ignorados por tamanho/limite recebem busca literal limitada a 4 MiB e aparecem só como próximo candidato.
2. **Antes de codar (`./aegis verify-contract`):** valida mecanicamente o contrato curto `.harness/runtime/contract.md` (parser Markdown com cercas e hierarquia, seções obrigatórias, fronteira unificada sobre as raízes de produto sem arquivos fora de `src/` nem diretórios genéricos, regras `hard` de `ARCHITECTURE.md` como `DETERMINISTIC-TIME`, zero pendências sem falsos positivos em `"todo"` do português, cenários `Dado / Quando / Então` não vazios com **ID único numérico `AC-1..N` obrigatório por cenário** em `## Casos de prova`, existência física de `path:Ln-Lm`, presença do símbolo citado na linha e **avisos *pre-flight* não bloqueantes** para `[novo]` em arquivo já existente e para ausência de teste listado em repos com diretório separado de testes). A IA auto-valida rascunhos com `--dry-run` (sem gravar selo); o humano aprova rodando `./aegis verify-contract` (sem `--dry-run`), gravando o selo `.harness/runtime/contract-verified.json` ancorado ao `baseCommitSha`, com os `AC-*` selados para continuidade e o digest das regras parseadas de `ARCHITECTURE.md` (mudar regra após o selo invalida guard/check até re-selar; comentário/formatação não): remover um cenário na mesma base exige declarar `- Aposenta AC-N: <motivo>` em `## Decisões`, sem apagar a linha de base numa tentativa de re-selo recusada.
3. **Depois da implementação autorizada (`./aegis check`):** depois do `git add`, vigia o escopo git **ancorado em `baseCommitSha`** (bloqueando commits antecipados fora da fronteira, `amend`/`rebase` pós-selo, zero alterações sob contrato ativo, symlinks, renames e exclusão de testes alheios), aplica **Diff-Guard via parser oficial TypeScript** nas linhas adicionadas de produção (bloqueando `/* eslint-disable */`, `// eslint-disable-next-line` sem regra nomeada, `@ts-ignore`, `@ts-nocheck` e `@ts-expect-error` sem justificativa `>= 8` chars, sem falsos positivos em *template literals* multi-linha ou *regex literals*), roda `tsc --noEmit` (com fallback para `tsconfig.app.json`), `eslint` unificado JS/TS (incluindo `Date.now()`, `new Date()`, `Date()`, `performance.now()`, `Math.random()` e duplo cast `as ... as ...`) — **inclusive em modo *diff-aware* (`eslint_diff`) nas linhas adicionadas e arquivos novos quando o projeto delega `lintCommand`** —, verificações estáticas puras em Node/AST (imports não declarados inclusive em projetos 0-deps + scanner de segredos em arquivos de texto de produção), executa a suíte de testes com relatório estruturado (`node --test` com reporter ESM oficial, Vitest/Jest nativo ou `testReportFile`), bloqueia `.only` em toda a suíte, bloqueia arquivos fantasmas, `skip`/`todo`, testes ocos, tautologias literais e **tautologias de mesma referência pura** (`expect(x).toBe(x)` preservando chamadas determinísticas `expect(fn()).toBe(fn())` e negações `.not`), e exige **1 caso folha aprovado distinto por `AC-1..N`** nos arquivos de teste modificados, gravando esse mapa AC→arquivo/título/`passed` no `last-check.json` existente; `./aegis status` só o expõe enquanto o fingerprint do check segue fresco (stale vira `null`, sem registro paralelo).

---

## Governança em 3 Camadas (`AGENTS.md` + `ARCHITECTURE.md` + Harness)

Em vez de misturar postura do agente, regras de arquitetura do software e comandos de build em um único arquivo gigante (`.cursorrules` / `CLAUDE.md`) e torcer para o modelo se auto-regular, o Aegis separa a governança em **3 camadas complementares**:

| Camada | Arquivo / Superfície | Papel no Sistema | Inspiração |
| :--- | :--- | :--- | :--- |
| **1. Disciplina Cognitiva** | [`AGENTS.md`](AGENTS.md) | Governa *como* a IA pensa e age (sem repetir o que a máquina já bloqueia): ler `brief.md`, escada de decisão PonyTail (*YAGNI → reuso → stdlib/nativo → mínimo*), mudanças cirúrgicas, evidência sobre suposição, perguntar só lacunas materiais e provas falsificáveis. | `andrej-karpathy-skills` + [DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail) |
| **2. Restrições do Software** | [`ARCHITECTURE.md`](ARCHITECTURE.md) | Define *o que este projeto específico permite, exige ou proíbe* (`hard` vs. `default`): ex. sem framework / native-first, SQLite, bitmask, centavos inteiros, imutabilidade, tempo determinístico. Lido dinamicamente pelo `./aegis brief` sem espelho JSON. | [DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail) (*native-first*, reuso, zero sobre-engenharia, código mínimo suficiente) |
| **3. Verificação Mecânica** | `./aegis` + [`eslint.config.js`](eslint.config.js) | Impõe de forma determinística (0 tokens) o que texto de prompt sozinho não garante: contexto AST exato, bloqueio *fail-closed* de edição fora de `src/`, `tsc`, `eslint` type-aware, checagem AST de imports/segredos e vínculo obrigatório contrato ↔ testes ativos (`AC-1..N`). | Análise estática local + fronteira de execução |

### Por que essa separação funciona melhor na IDE

- **Prompts menores e melhor aproveitamento de KV-Cache:** [`AGENTS.md`](AGENTS.md) permanece enxuto (sem persona genérica nem ruído de regras já mecânicas) e invariante entre tarefas, maximizando cache de prefixo na IDE; o contexto específico de `src/` e as regras pertinentes de [`ARCHITECTURE.md`](ARCHITECTURE.md) entram sob demanda no `brief.md`.
- **Regras do projeto compactas, portáveis e sempre presentes:** [`ARCHITECTURE.md`](ARCHITECTURE.md) usa formato telegráfico de 1 linha por regra (`- \`ID\` [hard|default] [forbid: ...]: regra`, teto ~10 regras / ~300 tokens), injetando **100%** das restrições do software no `brief.md` sem heurística nem falsos negativos. Um bloco `<!-- ... -->` no topo documenta o guia de estrutura para troca de projeto e é removido pelo parser (0 tokens no `brief.md`). Regras `hard` impedem violações silenciosas (e podem declarar `[forbid: ...]` cobrados no `verify-contract`); regras `default` abrem deliberação explícita com o humano quando a demanda pede exceção.
- **Fim da auto-regulação cega:** diretrizes como *Karpathy* e *PonyTail* melhoram muito o raciocínio do modelo, mas em prompt puro continuam probabilísticas. O harness fecha o ciclo cobrando mecanicamente escopo (`git status`), análise estática (`tsc` + `eslint` + AST) e provas executáveis (`src/**/*.test.*`).
- **Workflow objetivo para o desenvolvedor:** além de impor limites à IA, o fluxo (`brief` → contrato curto → `check`) estrutura como o dev conduz o agente — trocando tentativa e erro (*vibe coding*) por deliberação explícita de ambiguidades antes do código e liberando a revisão humana do trabalho mecânico para focar apenas em design e lógica de negócio.
- **Portabilidade entre projetos e IDEs (em evolução):** [`AGENTS.md`](AGENTS.md) e o CLI operam de forma agnóstica à IDE, separando as regras do produto em [`ARCHITECTURE.md`](ARCHITECTURE.md) (com guia de portabilidade embutido) e a configuração em `.harness/config/project.json`. Distribuição pré-1.0 por tarball instalável (`@farifran/aegis`, ver Instalação acima), sem copiar `lib/` para o projeto-alvo; publicação no npm ainda pendente.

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
#    materiais ou conflitos arquiteturais (se houver), escreve .harness/runtime/contract.md (~1 página),
#    faz revisão proporcional (normal: auto-revisão; alto/ambíguo: reviewer independente)
#    e valida + registra num comando, sem gravar o selo:
./aegis verify-contract --dry-run && ./aegis record-review PASS

# 3. Aprovação humana explícita (rodada pelo humano no terminal, nunca auto-carimbada pela IA):
#    grava .harness/runtime/contract-verified.json e destrava guard-path
./aegis verify-contract
# Dica (controle de tokens): se o alinhamento gerou muitos turnos, rode /compact no chat
# (ou abra nova conversa apontando para .harness/runtime/contract.md) antes de implementar.

# 4. Após implementação dos testes + código sob autorização, feche num comando:
git add -- <autorizados> && ./aegis check && ./aegis verify-staged
```

### Eficiência de Tokens e Controle de Turnos na IDE

Como o custo de uma sessão cresce quadraticamente (`contexto × turnos`), o Aegis reduz idas e vindas concentrando no `brief.md` (a 0 tokens) os fatos determinísticos que mais geram turnos desperdiçados:

- **Comandos locais + setup de testes + prefixo Node no `brief.md`:** `brief_renderer.mjs` reutiliza `project.json` e `describeLocalNodeRuntime()` (`product_checker.mjs`) para entregar `cwd`, `typecheck`, `lint`, `testes`, **setup de testes** (`vitest.setup.*`/`jest.setup.*` quando presente), `protectedPaths` e eventuais flags de runtime (`PATH` para Node `>= 22`, `NODE_OPTIONS="--no-experimental-webstorage"` em Node `>= 25`) já no Turno 1 — evitando leituras de configs e ciclos de depuração de ambiente nos testes focais.
- **Testes relacionados no `brief.md`:** os arquivos de teste correspondentes aos módulos incluídos e aos chamadores AST entram em 1 linha na cobertura (`Testes relacionados`), dispensando `find`/`grep` de testes antes de redigir o contrato.
- **Proporcionalidade e gates agrupados:** demanda trivial/bem especificada (1–2 arquivos, sem risco/conflito) usa `./aegis check --allow <arquivos>` sem brief/contrato/reviewer/selo, salvo hook que exija contrato; no fluxo completo, revisão normal é auto-revisão (reviewer independente só alto/ambíguo) e gates determinísticos são agrupados com `&&` para não reenviar contexto a cada turno.
- **Alinhamento `AC-1..N` sem retrabalho no `--dry-run`:** [`AGENTS.md`](AGENTS.md) e [`contract_verifier.mjs`](lib/lib/contract_verifier.mjs) alinham explicitamente o formato numérico `AC-1..N`, evitando falhas sintáticas no rascunho do contrato.
- **Contrato selado como checkpoint de contexto (`/compact`):** após `./aegis verify-contract`, `contract.md`, `ARCHITECTURE.md` e `brief.md` estão persistidos em disco. Rodar `/compact` no chat (ou iniciar uma conversa limpa) antes da implementação evita recarregar o contexto exploratório da descoberta durante todos os turnos de edição e testes.
- **Brief intacto em repositórios maiores:** ao gerar `./aegis brief` no terminal (ou com `--files`) e deixar a IA ler `.harness/runtime/brief.md` via leitura de arquivo (em vez de `&& cat` no shell quando o brief ultrapassa ~10 KB), evita-se truncamento de `stdout` no Turno 1 sem sacrificar o teto de evidência de 8 KB.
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
./aegis init --yes      # Gera .harness/config/project.json e rascunho de ARCHITECTURE.md (sem --yes: só preview)
./aegis status          # Estado atual + diagnósticos (node_modules, lintMode, cobertura das regras [hard])
./aegis clean           # Limpa .harness/runtime/ (preserva src/ e .harness/config/)
./aegis help            # Lista comandos e opções
```

**Integração com hooks de IDE (`UserPromptSubmit` + `PreToolUse` + `Stop`, contrato agnóstico `--json`) e plugin OpenCode:**
- **Plugin OpenCode ([`.opencode/plugins/aegis-brief.mjs`](.opencode/plugins/aegis-brief.mjs), descoberto automaticamente pelo OpenCode no projeto):** mesmo brief, mesma lógica fail-open/dedupe compartilhada em `lib/lib/brief_injection.mjs` — V1 via `chat.message` (parte de texto sintética) e V2 via `ctx.session.hook("prompt")` (brief anexado ao prompt admitido); o dedupe por demanda+`HEAD` impede injeção dupla se hook e plugin carregarem juntos.
- **`UserPromptSubmit` (injeção do brief, Discovery sem turno do modelo):** ao receber a demanda, gera o brief deterministicamente e o devolve como `additionalContext` do primeiro turno — o modelo não gasta turno pedindo a busca. Só injeta sem contrato ativo, com prompt não trivial e sem `--skip-brief`; demanda que nomeia caminho de arquivo existente não injeta (a IDE resolve num grep), salvo exclusão declarada (“sem alterar X”), em que a curadoria do brief vale; mesma demanda+`HEAD` não repete (dedupe em `.harness/runtime/brief-injected.json`). Fail-open: qualquer erro apenas não injeta, nunca bloqueia a conversa.
- **`PreToolUse` (edição de arquivo e `run_command`):** para edição de arquivos, aplica regra híbrida em torno de `./aegis guard-path <alvo> --json` (~40ms) — *fail-closed* dentro das raízes de produto (`resolveSourceRoots`), bloqueando fora delas apenas enquanto `contract.md` estiver ativo e liberando `artifactDirectoryPath`. Para `run_command`, bloqueia mecanicamente `./aegis verify-contract` sem `--dry-run` e escritas diretas em `contract-verified.json` ou `last-check.json` (complementado por guarda universal em `aegis_cli.mjs` que detecta variáveis de sessão de agente em Antigravity, Claude Code, Cursor, Codex CLI, Gemini CLI, OpenCode, Cline, Windsurf e Aider).
- **`Stop` (fim de turno, em vez de `PostToolUse` a cada edição):** dispara `./aegis check --json` automaticamente uma única vez quando `.harness/runtime/contract.md` **e** `.harness/runtime/contract-verified.json` existem — e **pula a reexecução** se `.harness/runtime/last-check.json` já comprovar PASS de um `./aegis check` estrito para o mesmo fingerprint *fail-closed* de `HEAD`, index staged, working tree/conteúdo, contrato, selo e configs (evitando rodar testes a cada edição parcial, evitando execução dupla manual + hook e evitando deadlock na pausa de aprovação humana), com proteção anti-loop (`terminationReason === 'NO_TOOL_CALL'`, `!continuationActive`, `!stopHookActive`, `executionNum === 0`). A resolução portável de runtime Node (troca Node embutido `< 22` por Node `>= 22` do `PATH` e aplica `--no-experimental-webstorage` no Node `>= 25`) roda centralizada em `product_checker.mjs` para CLI, scripts NPM e hooks.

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
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "node ./aegis_hook.mjs", "timeout": 30 }] }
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

*(Opcional — `git pre-commit` hook automático apenas quando houver contrato ativo: faça `git add`, rode `./aegis check` e o hook confere se o index continua exatamente o estado aprovado, sem repetir testes.)*
```bash
# em .git/hooks/pre-commit:
[ -f .harness/runtime/contract.md ] && ./aegis verify-staged
```

*(Opcional — repositórios cuja raiz de código não seja `src/`: o Aegis autodetecta `app/` e `lib/` quando `src/` não existe (exceto `lib/` do próprio harness vendorizado, que vira caminho protegido), ou aceita `AEGIS_SRC_DIRS=src,packages/core/src`. Foco de linguagens: **TypeScript/JavaScript e Python**. Python é analisado via `ast` da stdlib (`python3`, sem dependência nova) e verificado só pelos comandos declarados em `.harness/config/project.json` (`testCommand` pytest com `--junitxml` injetado, `lintCommand` ex. ruff, `typecheckCommand` ex. mypy); sem comando declarado e sem default JS/TS aplicável, o `check` avisa `lint/typecheck não configurado` em vez de passar em silêncio (`null` desabilita explicitamente). O pacote `typescript` só é carregado sob demanda para analisar JS/TS: projeto Python roda sem ele instalado.)*

**Portabilidade de Lint (`lintCommand` vs. [`eslint.config.js`](eslint.config.js)):**
- **Omitir `lintCommand` em `.harness/config/project.json` (recomendado para projetos JS/TS novos ou alinhados):** o `./aegis check` executa diretamente o [`eslint.config.js`](eslint.config.js) universal sobre 100% das raízes de produto (ou você pode estender/reusar suas regras ali).
- **Definir `lintCommand` (recomendado para projetos *brownfield* com ESLint legado ou outra stack):** o `lintCommand` roda o linter próprio do projeto sobre o repositório inteiro, enquanto o Aegis mantém suas regras JS/TS universais ativas em modo *diff-aware* (`eslint_diff`) apenas nas linhas adicionadas e arquivos novos — impedindo regressões (`any`, `Date.now()`, `as ... as ...`, floating promises) sem quebrar na dívida técnica pré-existente.
- **Definir `lintCommand: null`:** desabilita explicitamente o step de lint do projeto (use apenas em repositórios sem linter JS/TS).

---

## Formato Esperado de `.harness/runtime/contract.md`

Um contrato enxuto de ~1 página contendo:
- `## Escopo` (o que entra, o que fica de fora e o que foi podado por KISS)
- `## Arquivos` (caminhos em `src/` autorizados; marque arquivos novos com `[novo]`)
- `## Decisões` (escolhas humanas tomadas; `- Risco: alto` opcional — ausência é `normal`. Alto proíbe `record-review SKIP` e exige PASS de reviewer independente: configure `independentReviewerId` em `.harness/config/project.json` e registre `record-review PASS --reviewer <id> --review-digest <sha256>` — só identidade e digest, sem saída bruta)
- `## Casos de prova` (ao menos 2 cenários `Dado:` / `Quando:` / `Então:` não vazios **com dois pontos em linhas separadas** cobrindo sucesso e falha/limite, **cada um com seu ID único numérico `AC-1..N`** cobrado 1:1 nos títulos folha aprovados dos testes modificados pelo `./aegis check`):

```markdown
### AC-1: Cenário de sucesso
- Dado: estado inicial válido
- Quando: operação é executada
- Então: resultado observável esperado
```

---

## Estrutura do Projeto (principais módulos)

- [`aegis`](aegis) / [`lib/aegis_cli.mjs`](lib/aegis_cli.mjs): entrada CLI única e enxuta.
- [`.agents/hooks.json`](.agents/hooks.json) + [`.agents/aegis_hook.mjs`](.agents/aegis_hook.mjs) + [`.opencode/plugins/aegis-brief.mjs`](.opencode/plugins/aegis-brief.mjs): adaptadores nativos dos hooks `PreToolUse` (regra híbrida *fail-closed* em edição + bloqueio de auto-carimbo em `run_command`) e `Stop` (anti-deadlock e anti-loop `executionNum > 0`) no Antigravity.
- [`lib/lib/architecture_rules.mjs`](lib/lib/architecture_rules.mjs): parser enxuto de `ARCHITECTURE.md` (remove `<!-- ... -->` e fences, lê `ID` + `hard|default` + `[forbid: ...]`, e checa violações `hard` com negação ciente de cláusulas no `verify-contract`).
- [`lib/lib/workspace_skeleton.mjs`](lib/lib/workspace_skeleton.mjs): extrator AST TypeScript oficial (assinaturas públicas, compactação de `const` gigantes, fonte única de `tsconfig.json` `extends`/`paths`, imports reais, extração oficial de comentários JS/TS `extractJsTsComments`, varredura AST estrutural transversal, linhas de identificadores e auditoria de testes `inspectTestFileAssertions` contra `.only`/`{ only }`, testes ocos e tautologias literais/de mesma referência pura).
- [`lib/lib/ts_resolver.mjs`](lib/lib/ts_resolver.mjs): resolvedor semântico in-process via TypeChecker TS sobre arquivos em RAM (elimina homônimos em `directCallers`, resolve aliases/barrels e faz fallback seguro fora de TS).
- [`lib/lib/workspace_observer.mjs`](lib/lib/workspace_observer.mjs): varredura segura (anti-symlink real, `protectedPaths` com globs `/*`/`/**`/`*` case-insensitive em macOS/Windows, skip de arquivos `> 256 KB`, multi-raiz `src`/`app`/`lib`, `testReportFile`/`skipSkeleton`), cache de skeleton e validação estrita de digest.
- [`lib/lib/source_evidence.mjs`](lib/lib/source_evidence.mjs): seleção enxuta dos 1–2 arquivos de maior afinidade AST (teto de 8 KB de código, sem léxico PT→EN embutido, grafo 1-hop direto via AST e janelamento `O(L)` por *prefix-sum*).
- [`lib/lib/topography.mjs`](lib/lib/topography.mjs): mapa topográfico compacto (`<= 150` símbolos, ordenado por tipo `FUNCTION → CLASS → CONST`) sob silêncio léxico em repositórios grandes.
- [`lib/lib/discovery_assessment.mjs`](lib/lib/discovery_assessment.mjs): estado epistemológico explícito do Discovery (`CANDIDATES`/`UNKNOWN`/`INCOMPLETE`/`NOT_APPLICABLE`), motivos de incerteza/incompletude e candidatos com papel e âncoras.
- [`lib/lib/brief_renderer.mjs`](lib/lib/brief_renderer.mjs): cobertura de evidência com contagem de linhas (`NL`), lente arquitetural, **testes relacionados**, **comandos locais + setup de testes + prefixo Node detectado**, 1-hop imports (incluindo `tsconfig.json` `paths`), chamadores semânticos com distribuição *round-robin*, varredura AST estrutural e renderização numerada de `brief.md` com cercas Markdown dinâmicas.
- [`lib/lib/contract_verifier.mjs`](lib/lib/contract_verifier.mjs): verificação mecânica de `contract.md` (parser Markdown com cercas e hierarquia, referências `path:Ln-Lm`, símbolos nas linhas citadas, fronteira de governança, regras `hard`, `AC-1..N` obrigatório por cenário, avisos *pre-flight* de `[novo]` existente / testes em diretório separado e selo unificado `validateContractStamp` com `baseCommitSha`).
- [`lib/lib/node_test_reporter.mjs`](lib/lib/node_test_reporter.mjs): custom reporter ESM oficial para `node --test` emitindo `aegis.test_report.v1` com normalização de `file://` (Node 20+), isolamento por arquivo e filtragem de nós folha.
- [`lib/lib/path_guard.mjs`](lib/lib/path_guard.mjs): validador *fail-closed* e anti-symlink para hooks de pré-edição de IDEs (`./aegis guard-path [--json]`).
- [`lib/lib/project_onboarding.mjs`](lib/lib/project_onboarding.mjs): onboarding determinístico (`./aegis init`) e diagnósticos pré-voo em `./aegis status` (cobertura mecânica de regras `[hard]`, `lintMode`, runner e dependências).
- [`lib/lib/product_checker.mjs`](lib/lib/product_checker.mjs) + [`eslint.config.js`](eslint.config.js): verificação pós-implementação (escopo git ancorado em `baseCommitSha` via `parseGitNameStatusZ`, `diff_guard` via parser oficial TS, resolução portável de runtime Node `buildChildNodeEnv`/`describeLocalNodeRuntime`, `tsc` com fallback `tsconfig.app.json`, `eslint` unificado JS/TS + `eslint_diff`, checagem AST de imports/segredos e verdade do runner de testes + bloqueio de `.only`, ocos e tautologias).

## Benchmarks

- [`benchmarks/discovery/holdout_aegis.mjs`](benchmarks/discovery/holdout_aegis.mjs): holdout do Discovery sobre `lib/`; rode `npm run aegis:bench:holdout` para medir seleção, bytes, desperdício, silêncio e estados localmente.
- Não congelamos métricas neste texto: snapshots apodrecem. O comando é a fonte de medição; o brief continua local, determinístico e a 0 tokens de LLM.

## Scripts NPM

```bash
npm test                        # Suíte de testes isolados do harness (skeleton, ts-resolver, intake, discovery, guard e CLI)
npm run aegis:bench:holdout     # Benchmark holdout do discovery sobre lib/
npm run aegis:lint              # ESLint no harness e raízes configuradas
npm run aegis:verify-structure  # lint + check --skip-diff (tsc + verificações estáticas AST sobre as raízes configuradas)
npm run aegis:check             # Atalho para ./aegis check
```

## Notas de Manutenção e Simplificação Futura (Backlog)

- **S1 — Distribuição instalável e `./aegis init --ide` (portabilidade + adaptadores por IDE):** empacotar o Aegis como CLI instalável (`npm`/`npx`) que entra no repositório do produto, autodetectando `package.json` (`vitest`/`jest`/`node --test`, `typecheck`, `lint`, `protectedPaths` e `testReportFile`) para gerar `.harness/config/project.json` sem copiar `lib/` nem rodar `npm install` por conta própria (emitindo aviso *pre-flight* de 1 linha se `node_modules` estiver ausente). Como próxima automação de maior valor: `./aegis init --ide <antigravity|claude|cursor|opencode>` detectar a IDE (via marcadores no workspace, ambiente ou flag explícita, já que `process.env` costuma estar ausente quando o humano roda o CLI no terminal) e gerar automaticamente os adaptadores finos de hook equivalentes — `.agents/hooks.json` (Antigravity), `.claude/settings.json` (Claude Code), `.cursor/hooks.json` (Cursor) e plugin `opencode.json` (OpenCode) — apontando para `./aegis guard-path --json` e `./aegis check --json`, mantendo [`AGENTS.md`](AGENTS.md) e o core do CLI 100% agnósticos à IDE.
- **S2 — Calibração conservadora e evolução medida do discovery (`source_evidence.mjs`):** manter a calibração conservadora (pular *barrel facades*, restringir prefixo de 4 letras contra falsos cognatos como `move`/`moveis`, diferenciar símbolos exportados de internos e exigir definição específica/colaborador forte em Pick #1/#2) e só decidir qualquer nova heurística ou poda adicional depois de replicar o benchmark em um segundo repositório maior (300+ arquivos), medindo com o benchmark executável disponível no repo em vez de números congelados em documentação.
- **S3 — Modularização da suíte de testes do harness (`lib/substrates/test/test_discovery_and_cli.test.mjs`):** não afeta o runtime nem o contexto da IDE (usado apenas em `npm test`), mas concentra um arquivo único grande com boilerplate repetido (`mkdtempSync`/`rmSync`, `cpSync`, `git init`). Quando voltar a evoluir o harness, extrair um `_helpers.mjs` enxuto (`withTempRepo`, `initGitRepo`, `copyHarness`, `humanEnvFor`), dividir por domínio em arquivos menores (`test_discovery_brief`, `test_contract_and_guards`, `test_product_checker`, `test_cli_e2e`) preservando todas as asserções; a execução já é via `node --test` nativo (0 deps).
- **S4 — Subagente `reviewer` / `auditor` (somente-leitura, pré-selo `S4.1` e pré-`check` `S4.2`, complementar ao `research`):**
  - Implementado via agente dedicado `reviewer` somente-leitura no OpenCode (com `read`/`grep`/`glob` + `git diff`/`show`/`status`/`log`) + skill global `opencode-reviewer` no Antigravity + gatilho mecânico offline no `Stop` hook de [`.agents/aegis_hook.mjs`](.agents/aegis_hook.mjs), proporcional ao risco: contrato normal segue com auto-revisão, sem reviewer obrigatório; contrato `- Risco: alto` (ou risco ambíguo/inválido) exige auditoria `S4.1` no turno de criação/edição do contrato e `S4.2` após `./aegis check` verde em edições de código, fail-closed — `--skip-review` e ausência do OpenCode não dispensam (outro reviewer independente satisfaz). O legado `contract_reviewer.mjs` / `./aegis review-contract` foi removido para manter o núcleo do Aegis 100% livre de cliente HTTP/LLM e agnóstico à IDE.
- **P2 (Opcional pós-benchmark) — API Surface Diff:** comparar assinaturas públicas exportadas antes/depois via `workspace_skeleton.mjs` para sinalizar quebras de contrato de API no `./aegis check` sem custo de tokens, condicionado à utilidade comprovada em uso real.
- **P3 (Análise futura de factibilidade vs. ganho) — Ideias selecionadas de [`parallax-labs/context-harness`](https://github.com/parallax-labs/context-harness):** avaliar custo KISS vs. ganho real em três frentes, mantendo explicitamente fora do escopo embeddings vetoriais/RAG pesado, SQLite/Rust daemon e runtime próprio de agentes/Lua:
  1. *Typed outcomes* uniformes em `verify-contract --json` / `check --json` (alinhados ao padrão `code`/`fixHint` de `guard-path`) + checkpoint de progresso por `AC-1..N` no `./aegis status` para retomada conservadora pós-`/compact` ou reinício de sessão.
  2. Servidor MCP stdio opcional e *workspace-scoped* (condicionado a `S1`) para consultas AST sob demanda (`TypeChecker` aquecido em memória para janelas/chamadores fora do Top-2 e checks `--dry-run`, nunca expondo a selagem humana `verify-contract`).
  3. Fusão híbrida determinística `AST + BM25` em JS puro (condicionada a `S2`, apenas se benchmarks em repositórios `300+` arquivos, docs/ADRs ou stacks não-TS indicarem ganho líquido sobre o discovery AST atual).
- **D1 — Limpeza e higiene contínua de governança:** manter `AGENTS.md` enxuto (baixo custo de prefixo/KV-Cache), preservar dependências mínimas de dev no harness (`typescript`, `eslint`, `@eslint/js`, `typescript-eslint`, `tsx`, `@types/node`) e revisar periodicamente se algum guardrail do projeto real já pode migrar para regra nativa do linter/compilador.

---

## Referências e Inspirações

- **[DietrichGebert/ponytail](https://github.com/dietrichgebert/ponytail):** disciplina *native-first*, reuso do código/stdlib existente e código mínimo suficiente refletida em [`ARCHITECTURE.md`](ARCHITECTURE.md) e nas regras AST.
- **`andrej-karpathy-skills`:** princípios pragmáticos de engenharia com LLMs (*Think Before Coding*, *Simplicity First*, *Surgical Changes* e *Goal-Driven Execution*) refletidos em [`AGENTS.md`](AGENTS.md) e verificados mecanicamente pelo harness.
