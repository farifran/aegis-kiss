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
   arquivo com mais de 8 pontos vira subunidades por faixa de linhas;
   pedidos em paralelo; aplicação e prova de cada subunidade em
   separado. Ordenação pelos arquivos com mais pontos; N em paralelo
   (padrão 5).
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
   `robot.humanReview`.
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

- Robô real (sem chave neste ambiente).
- `npm test` completo do Aegis; `test:fast` 98/98 verde, incluindo
  `sweep.test.mjs`.
- Robô real depois destas regras automáticas: a medição 87 → 15
  foi do coordenador, com intervenção manual; este ambiente não
  repetiu o robô.
- Selo humano do contrato Aegis: o protocolo pediu TTY e não foi
  forjado.
