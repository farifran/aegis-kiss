# Varredura genérica do Aegis

A ideia do dono: demandas que precisem procurar em todo o sistema devem
rodar de forma eficiente. Os avisos de lint do Askesis são só o teste
disso. O motor em `lib/lib/sweep/` não conhece lint: a demanda declara
detector, passe determinístico opcional, prova, orçamento e paralelismo.

Selo humano não forjado. Robô real não rodou neste ciclo (sem chave).

## Arquitetura

1. **Detector** (`detectors.mjs`): recebe a raiz e devolve pontos
   `{arquivo, linha, coluna, tipo, mensagem, contexto}`.
   Implementações: `eslint`, `tsc`, `grep`, `ast`, `test-failures`.
2. **Passe determinístico** (`deterministic.mjs`): opcional, plugável.
   O kind `lint-no-explicit-any` chama o pipeline da faixa C
   (`lib/lib/lint_pipeline.mjs`, origem
   `cursor/ciclo-tipos-projeto@ea831c2f`, PR #398): BASE COMBINADA
   `fa9f7fe6` (lote + checker + produção + teste) e, em seguida, o
   passe de tipos do projeto (símbolo do checker, import, posição
   segura) e a reescrita contextual de teste
   (`cursor/ciclo-testes@5b9e7a56`, PR #395). Outros detectores
   podem não ter passe.
3. **Unidades** (`engine.mjs`): pontos agrupados por arquivo;
   `planSlices` de `demand_slicing.mjs` mantém dependentes juntos;
   arquivo com mais de 8 pontos vira subunidades por faixa de linhas,
   mesmo quando `planSlices` o agrupou com dependentes. Uma leva não
   mistura duas subunidades do mesmo arquivo. Pedidos em paralelo;
   aplicação e prova de cada subunidade em separado. Ordenação pelos
   arquivos com mais pontos; N em paralelo (padrão 5).
4. **Robô** (`robot.mjs`): cliente OpenAI-compatível. Padrão OpenCode
   Go `glm-5.3`, `reasoning_effort: low`, `json_object`,
   `max_tokens: 16384`. Base URL, modelo e **nome** da env da chave
   são configuráveis. A chave nunca é logada.
5. **Prova**: barata por unidade (detector da unidade + tsc do
   programa reutilizado). Erro em arquivo dependente é atribuído ao
   arquivo editado que o causou. Se a prova da leva falha entre
   arquivos, a leva não é desfeita inteira: as respostas já recebidas
   voltam arquivo por arquivo, sem nova chamada, e ficam os que
   passam sozinhos. A `budgetGuard` só conta "sem progresso" depois
   dessa isolação. Completa uma vez no fim. Unidade que quebra pode
   tentar de novo uma vez com o erro exato, inclusive de dependentes.
   Troca de mecanismo de sanitização (`innerHTML` → `DOMParser`) ou
   edição de código de segurança é rejeitada e marcada em
   `robot.humanReview`. Na demanda tsc, asserção non-null `!` nova é
   rejeitada: o ponto continua aberto. Prefira guarda, valor padrão
   ou estreitamento. JSON vazio ou truncado do robô, do detector ou
   do filho com heap maior não derruba a varredura; `--out` grava o
   relatório parcial mesmo em falha. O stdout do filho é lido de
   arquivo, não de pipe.
6. **Orçamento**: `budgetGuard` existente; parada por falta de
   progresso, teto de allowance ou tempo de parede. Relatório JSON
   com pontos antes/depois por etapa, chamadas, tokens, custo e tempo.

Regras fixas, independentes da demanda: nunca enfraquecer regra,
editar config de lint/ts/package, adicionar `eslint-disable` /
`@ts-ignore` / `@ts-expect-error` / `@ts-nocheck`, pular ou apagar
teste, nem forjar o selo humano. A prova rejeita essas edições.

Heap: o lote determinístico de lint precisou de mais heap que o
padrão do Node (~2,3 GiB neste ambiente). Se o limite atual for
menor que 5 GiB, o passe sobe um filho com
`--max-old-space-size=6144`.

Sessão TypeScript: checker, produção e teste reusam o mesmo Language
Service (`refreshSessionBaseline` entre passes). O passe de tipos do
projeto abre uma sessão nova sobre o disco já transformado.

## Contrato da demanda

Arquivo JSON passado a `aegis sweep --demand <arquivo.json>`:

| Campo | Papel |
|---|---|
| `instruction` | Texto que o robô recebe |
| `detector.kind` + `detector.options` | Qual detector e opções |
| `deterministicPass.kind` | Opcional |
| `proof.cheap` / `proof.full` | Prova barata e comandos finais (`argv`, sem shell) |
| `budget` | `tokens`, `allowanceUsd`, `wallMs`, `noProgressWaves` |
| `concurrency` | Padrão 5 |
| `robot` | `baseUrl`, `model`, `apiKeyEnv`, `reasoningEffort`, `maxTokens` |

CLI:

```
./aegis sweep --demand demands/lint-no-explicit-any.json --root <cópia-askesis> --no-robot --json --out relatorio.json
```

`--robot fake` usa o robô determinístico vazio (testes). Sem
`--no-robot`, a chave sai só da env nomeada em `robot.apiKeyEnv`.

## Como adicionar um detector

1. Implemente `detectX(root, options)` em `lib/lib/sweep/detectors.mjs`
   devolvendo `{ ok, points, elapsedMs }`.
2. Registre o kind no `Map` `DETECTORS`.
3. A demanda passa a declarar `"detector": { "kind": "x", "options": {} }`.
4. Cubra o kind com um teste em `lib/lib/sweep.test.mjs` sem rede.

Passe determinístico novo: registre o kind em
`lib/lib/sweep/deterministic.mjs`. O motor só chama o kind pedido.

## Demandas de exemplo

### `demands/lint-no-explicit-any.json`

Régua atual do Askesis pré-lint (`86a34935`): avisos ESLint
(`no-explicit-any` e regras irmãs), passe determinístico de lint com
a faixa C, prova eslint + tsc app/test + suíte.

### `demands/tsc-no-unchecked-indexed-access.json`

Tipo diferente, também varre o Askesis inteiro: o detector roda
`tsc --noUncheckedIndexedAccess` **sem editar** `tsconfig`. O projeto
já tem `strict: true`; o flag extra é o que produz pontos novos
(acesso indexado possivelmente `undefined`). É mensurável (contagem
de erros TS) e verificável pela suíte 678 e pelo tsc atual do
projeto, que precisa continuar verde. Sem passe determinístico: o
motor genérico não depende de lint.

## Resultados medidos (`--no-robot`)

Cópias isoladas de Askesis `86a34935`. Sem robô, sem chave.

### Lint

| Etapa | Pontos | Tempo |
|---|---|---|
| Detector antes | 327 (filtro das regras da demanda; o pipeline interno viu 329 avisos / 0 erros / 43 arquivos) | 2,4s |
| Base combinada `fa9f7fe6` | 96 | 193,3s |
| Passe tipos do projeto (faixa C) | 87 (9 mantidos, 5 imports, 36 revertidos) | 25,4s |
| Reescrita contextual de teste (PR #395) | 82 (5 mantidos, 17 revertidos) | 6,4s |
| Determinístico total (filho 6 GiB) | 82 | 238,1s |
| Detector depois | 82 (79 `any` + 3 innerHTML, 25 arquivos) | 2,1s |
| Prova completa | eslint 82/0, tsc app+test verde, suíte 678/678 | 24,9s |
| Ponta a ponta `--no-robot` | 82 | 269,8s |

A faixa C sozinha tinha fechado 87 em 259,9s ponta a ponta. O passe
de teste baixou para 82 com tsc e 678/678 verdes; o tempo subiu
cerca de 10s, o próprio passe levou 6,4s. Mantido.

### tsc `noUncheckedIndexedAccess`

| Etapa | Pontos | Tempo |
|---|---|---|
| Detector antes | 428 erros únicos / 56 arquivos | 5,4s |
| Determinístico | (não há) 428 | — |
| Detector depois | 428 | 5,1s |
| Prova completa | tsc app+test verde (opções atuais do projeto), suíte 678/678 | 22,2s |
| Ponta a ponta `--no-robot` | 428 | 37,8s |

Sem robô os 428 erros do detector estrito permanecem: o tsc do
projeto continua verde porque o flag extra não entra no tsconfig.

## Lições do robô real (base 87)

Medição do coordenador sobre Askesis `86a34935` + `ea831c2f`:
87 → 37 → 15 avisos, 571s ponta a ponta, 50 chamadas, 382 mil
tokens, US$0,18, tsc verde, 678/678. O runner local precisou de
intervenção manual. O motor agora faz sozinho:

1. Leva com erro entre arquivos: reaplica respostas arquivo a
   arquivo e mantém os que passam sozinhos, sem nova chamada.
2. `budgetGuard` não declara "sem progresso" antes dessa isolação.
3. Arquivo grande: subunidades de até 8 pontos por faixa de linhas.
4. Nova tentativa: erro exato da prova, inclusive de dependentes.
5. Sanitização/`render/dom.ts`: rejeita e marca revisão humana.

Os testes dessas regras usam robô falso, sem rede.

## Medição real do coordenador em `733bf478`

Cópias limpas do Askesis `86a34935`, robô real, chave só na máquina
do coordenador.

- Demanda tsc: saiu com código 1 depois de 547s,
  `[AEGIS][ERROR] Unexpected end of JSON input`, e não gravou
  `--out`. O disco ficou em 150 de 428 pontos, tsc e suíte 678/678
  verdes. Causa: `JSON.parse` de stdout vazio ou truncado (resposta
  do robô na nova tentativa, que não estava no `try` da leva). O
  relatório parcial agora é sempre gravado.
- Demanda lint: 46 pontos, robô em 512s (a medição manual tinha
  chegado a 15 em 312s). `services/cloud.ts` entrou num grupo de
  dependentes e não foi dividido; sobraram 22 avisos nele. 39
  chamadas, 184 mil tokens de prompt (~4,7 mil por chamada). A
  lentidão veio do paralelismo efetivo: o grupo grande era uma
  unidade só, com arquivos pedidos em sequência, e cada chamada
  levava o arquivo inteiro. A divisão por arquivo e por pontos
  devolve essas subunidades à leva paralela.
- A demanda tsc adicionou 62 asserções `!`, a maioria em testes.
  Isso agora é rejeitado.

## Segunda medição real em `93769cde`

Relatórios gravados, tsc e 678/678 verdes.

- Lint: 327→82→33 em 904,7s, acima de 840s. Robô 647s, 43 chamadas,
  268.292 tokens, US$0,155. `cloud.ts` foi dividido em 8/8/6, mas as
  três subunidades foram revertidas e sobraram 22 avisos. Causa: a
  prova comparava os pontos restantes do arquivo inteiro com o
  tamanho da subunidade (19 restantes não é menor que 8). 67
  `as unknown as` adicionados. `humanReview` duplicou `render/dom.ts`.
- tsc: 428→341 em 765s, 12 chamadas, parou em
  `allowance_cap_reached` com o teto de US$0,15 da demanda. Nenhum
  `!`. O robô contou 58 resolvidos; o detector mediu 87.
  `habitActions.test.ts` foi marcado kept subindo de 8 para 9 pontos
  e envolveu asserção em `if (original)`.

Correções: pool contínuo (chamadas do robô em paralelo, prova
serializada), prova da subunidade pelo saldo do arquivo, unidade que
aumenta pontos é revertida, guarda `if` em teste é rejeitada,
`resolvedPoints` sai do detector, `humanReview` deduplicado,
`as unknown as` acima de 10 vai para revisão, CLI
`--budget-tokens/--budget-usd/--budget-ms`, tetos da demanda
3.012.532 tokens e US$0,40, parede 840s conferida durante o pool.

## Comando para o coordenador (robô real)

A chave só por env var. Não passe a chave na linha de comando.

```
export OPENCODE_API_KEY=...   # já no ambiente do coordenador; não cole no chat
./aegis sweep --demand demands/lint-no-explicit-any.json --root <cópia-askesis> --json --out /tmp/sweep-lint-robot.json
./aegis sweep --demand demands/tsc-no-unchecked-indexed-access.json --root <outra-cópia-askesis> --json --out /tmp/sweep-tsc-robot.json
```

Padrão do robô: `https://opencode.ai/zen/go/v1`, modelo `glm-5.3`,
env `OPENCODE_API_KEY`. Para outro provedor, edite `robot.baseUrl`,
`robot.model` e `robot.apiKeyEnv` na demanda.

## O que não foi verificado

- Robô real depois destas correções: este ambiente não tem a chave.
  O coordenador precisa repetir as duas demandas.
- `test:fast` 102/102 verde.
- `npm test` local: 385/400. As 15 falhas já existiam em `733bf478`
  (limites de linha, checkJs do `lib/` inteiro, holdout, selo).
  Esta correção não acrescentou falha nova.
- Selo humano do contrato Aegis: o protocolo pediu TTY e não foi
  forjado.
