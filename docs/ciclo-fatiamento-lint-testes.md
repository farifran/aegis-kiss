# Ciclo de fatiamento de lint — faixa testes

Demanda: zerar avisos de lint no Askesis pré-lint (329 avisos, 0 erros, 43 arquivos),
sem enfraquecer regra, sem editar config, sem novo `eslint-disable`, com typecheck
app+testes e suíte 678/678 verdes. Faixa: `any` explícito em arquivos de teste
(`*.test.ts`, helpers, mocks, fakes) via fakes tipados, spies tipados, construtores
de fixture, visão mutável de estado readonly e Request/Event falsos tipados.

Cópia isolada nova a cada iteração, a partir de `86a34935` (pai de `8d528d5`).
Selo humano não forjado. Robô fora deste ciclo (sem chave). Meta de ponta a ponta:
≤840s, incluindo estimativa de 3s por aviso restante para a etapa de robô.
>840s projetados = reprovado.

O lote padrão (mecânico + contextual/`unknown`) não estava no branch de partida;
a infraestrutura `checker_pass.mjs` veio da faixa contextual só como motor do lote,
sem o passe do checker dessa faixa. Pipeline desta faixa: lote padrão + passe de
teste + uma prova final.

## Medição inicial (antes da iteração 1)

Cópia isolada, eslint JSON:

- Pré-lint: 329 avisos / 0 erros / 43 arquivos. Testes: **265** avisos (257 `any`).
  Produção: 64 avisos (62 `any`).
- Depois do lote padrão: **262** avisos. Testes: **208** (207 `any` + 1 innerHTML).
  Produção: 54. Maior arquivo de teste restante: `services/dataMerge.test.ts` (110).
- No restante de teste: 49 `(x as any).membro`, 1 `(x as any)[k]`, 12 `= … as any`,
  80 outros `as any`, 65 anotações.

## Tabela

| Iter | Ideia e porquê | Avisos lote / passe / final | `any` resolvidos | `as unknown as T` | tsc | suíte | Tempo lote / passe / prova / suíte / total | Ponta a ponta projetado | Reverts | Veredito |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Visão mutável em teste: `(x as any).campo` e `(x as any)[k]` viram `as unknown as { -readonly [K in keyof T]: T[K] }`. Maior perda restante da faixa: `dataMerge.test.ts` monta fixture escrevendo `habits`/`quests` readonly. | 262 / 230 / 230 | 32 | +32 | verde | 678/678 | 31,4s / 2,4s / 6,0s / 16,9s / 73,3s | 763s (230×3s) | 1 | mantida |
| 2 | Construtor de fixture tipado + queda de `as any` redundante em teste quando o valor já é atribuível ao contexto. Depois da visão mutável, `dataMerge.test.ts` ainda tinha `makeHabit(... ) as any` e `times: […] as any` cujo contexto já aceitava o valor sem o cast. | 262 / 169 / 169 | 61 | +32 | verde | 678/678 | 30,8s / 3,9s / 6,1s / 16,6s / 74,1s | 581s (169×3s) | 2 | mantida |
| 3 | Vínculo de módulo: `let fn: any` em teste recebe o tipo da atribuição `mod.fn`. Alvo: 10 anotações em `i18n.test.ts`. A faixa contextual já tinha tentado queda global de cast redundante; aqui o ganho da iteração 2 foi só em teste, e esta ideia é outra. | 262 / 168 / 168 | 1 | +32 | verde | 678/678 | 30,9s / 6,3s / 6,0s / 16,6s / 76,9s | 581s (168×3s) | 11 | mantida |
| 4 | Fake Request/Event/objeto de teste: parâmetro ou variável `any` cujos campos são lidos/chamados vira tipo estrutural com `unknown`. Alvo: `postMessage(msg: any)`, `req: any` de IndexedDB falso, handlers de evento. | 262 / 156 / 156 | 12 | +32 | verde | 678/678 | 30,8s / 7,4s / 6,1s / 16,4s / 77,1s | 545s (156×3s) | 17 | mantida |
| 5 | `vi.mocked(fn)` no lugar de `(fn as any).mock`. Alvo: 3 leituras de `loadState.mock.calls` em teste. O isolamento reverteu as 3: o mock tipado do Vitest não fechou `calls[0][0]` sem outro cast. | 262 / 156 / 156 | 0 | +32 | verde | 678/678 | 31,3s / 8,6s / 6,1s / 16,7s / 78,7s | 547s (156×3s) | 20 | descartada |
| 6 | Fixture `const x: any = { ... }` tipado pelo contexto de uso (Habit/AppState) ou pelo tipo do literal. Habit/AppState muitas vezes não estão importados; o tipo impresso do literal passa de 180 caracteres. | 262 / 156 / 156 | 0 | +32 | verde | 678/678 | 30,2s / 8,0s / 6,1s / 16,9s / 77,5s | 546s (156×3s) | 19 | descartada |
| 7 | `any` aninhado em teste (`Promise<any>`, `Map<string, any>`, parâmetro restante) vira `unknown`, com isolamento. Distinto de vi.mocked e da fixture da iteração 6. | 262 / 150 / 150 | 6 | +32 | verde | 678/678 | 32,6s / 18,9s / 6,2s / 16,8s / 91,2s | 541s (150×3s) | 63 | mantida |
| 8 | Cherry-pick da iteração 7 sobre a base A `6580139` (136 avisos). A já tinha o passe de teste até fakes/vínculo; faltava `any` aninhado → `unknown`. | 224 / 215+prod / 131 | 5 nested | +43 | verde | 678/678 | 36,7s / 35,5s checker + 2,9s prod + 19,0s teste / 12,4s / 16,5s / 139,8s | 533s (131×3s) | 61 no teste | mantida (nova melhor base) |
| 9 | Casts de teste que pedem Partial ou união: `(window as any)` cai quando Window já declara o campo; literal de objeto vira `Partial<T>`; `null as any` vira `T \| null`. | 224 / 215+prod / 116 | 15 | +54 | verde | 678/678 | 34,7s / 36,7s checker + 2,8s prod + 19,0s teste / 12,3s / 16,7s / 139,1s | 487s (116×3s) | 67 no teste | mantida |
| 10 | Alias `typeof import()` para `let fn: any` ligado a módulo dinâmico, e `unknown` nos fakes restantes de SW/pentest. Alvo: i18n (9), pentest (11), swNavigation (8). Sobre a base A fechou 115. Sobre o combo D+f533087 o alias ficou em 0 mantidos e o final continuou 96. | 224 / 215+prod / 115; combo D 96 | 1 na base A; 0 no combo | 73 no repo | verde | 678/678 | 34,8s / 34,6s checker + 2,7s prod + 23,9s teste / 12,3s / 16,5s / 140,6s | 486s (115×3s) | 84 no teste | mantida na base A; sem ganho no combo 96 |
| 11 | Base combinada `fa9f7fe6` (lote D + passes de `f533087`, 96). Reescrita contextual só em teste: some `: any` de parâmetro quando o contexto tipa o callback; `as any` vira a união/tipo contextual se o nome já está no arquivo ou o alias expande; `let fn: any` recebe o tipo da atribuição; retorno `(): any => fn()` vira `ReturnType<typeof fn>`. Sem import novo (faixa C). | 170 / 154+147+89 / 89 | 7 no passe contextual | 68 | verde | 678/678 | 85,6s lote / 44,3s checker + 9,3s prod + 24,8s teste / 10,6s / 16,7s / 195,6s | 463s (89×3s) | 100 no teste | mantida (abaixo de 96) |

Leitura da iteração 1: o passe de teste baixou 262→230 em 2,4s, typecheck e suíte
verdes. Testes 208→176. `dataMerge.test.ts` 110→78. A visão mutável não cobre
`times: […] as any`, retorno `any` do construtor de fixture, nem
`(local as any).habits.push` quando o mesmo statement ainda tem outros `as any`
que o isolamento reverteu. Projeção 763s cabe em 840s só com robô otimista a
3s/aviso; o restante 230 ainda impede fechar sem reduzir bem mais avisos.

## Iteração 1 — detalhe

- Cópia: `/tmp/askesis-iter1`, HEAD `86a34935`, 329 avisos conferidos antes.
- Mecânico: 9. Lote: 58 `any` mantidos (42 contextuais + 16 unknown).
- Passe de teste: 32 visões mutáveis mantidas, 1 revertida, 2,4s, sem timebox.
- Prova final: lint 230/0, tsc app+testes verde, suíte 678/678.
- Baseline já tinha 19 `as unknown as`; depois 51 (delta +32, igual ao passe).
- Tempo determinístico 73,3s. Estimativa de robô 690s. Projetado 763s ≤ 840s.

## Iteração 2 — detalhe

- Cópia nova `/tmp/askesis-iter2`, 329 avisos conferidos antes.
- Mesmo lote 262. Passe de teste: 32 visões mutáveis + 0 retornos de fixture + 61 casts redundantes; 2 reverts; 3,9s.
- O retorno `makeHabit(): any` não mudou: o tipo de contexto é `Habit`, e `Habit` não está importado nesse arquivo (`typeNamesVisible` recusou). Sem o import, o cast `as any` no resultado ainda era redundante porque `any` é atribuível a `Habit`.
- Prova final: lint 169/0, tsc verde, suíte 678/678. Testes 176→115. `dataMerge.test.ts` 78→19.
- Tempo determinístico 74,1s. Estimativa de robô 507s. Projetado 581s ≤ 840s.
- Restante da faixa: anotações `: any` / `let x: any` (i18n, fakes de SW, pentest), `(window as any)`, `null as any` em fronteira, spies sem `vi.mocked`.

## Iteração 3 — detalhe

- Cópia nova `/tmp/askesis-iter3`, 329 avisos conferidos antes.
- Passe de teste: 1 vínculo de módulo mantido (`compareStrings`), 11 revertidos; 6,3s.
- `i18n.test.ts` 10→9. `t` e `format*` imprimem tipo longo ou nome pouco visível; `setLanguage('xx')` não cabe na união `'pt'|'en'|'es'`. Isolamento por statement reverte o grupo da linha.
- Prova final: lint 168/0, tsc verde, suíte 678/678. Testes 115→114.
- Tempo determinístico 76,9s. Projetado 581s ≤ 840s. Ganho pequeno, mas queda real com prova verde.

## Iteração 4 — detalhe

- Cópia nova `/tmp/askesis-iter4`, 329 avisos conferidos antes.
- Passe de teste: 12 fakes estruturais mantidos, 17 revertidos no total do passe; 7,4s.
- `cloud.test.ts` 5→3 (`postMessage` tipado). `pushWorker.test.ts` 3→1. `scenario-test-4` 11→7.
- `swNavigation.test.ts` continua 11: vários `any` estão em `Promise<any>`, `Map<string, any>` e alias `(event: any)`, fora de parâmetro/variável simples.
- Prova final: lint 156/0, tsc verde, suíte 678/678. Testes 114→102.
- Tempo determinístico 77,1s. Projetado 545s ≤ 840s.
- A faixa contextual cherry-pickou este passe de teste no commit `c169ee39`; não repetir ideias já tentadas lá (queda global de cast, helper de membro).

## Iteração 5 — detalhe

- Cópia nova `/tmp/askesis-iter5`, 329 avisos conferidos antes.
- `vi.mocked`: 0 mantidos, 3 revertidos. Final continua 156. Sem ganho.
- Código revertido (`c594ad71`). Veredito: descartada.

## Iteração 6 — detalhe

- Cópia nova `/tmp/askesis-iter6`, 329 avisos conferidos antes.
- Partial/contexto de fixture: 0 mantidos. Final continua 156.
- Duas iterações seguidas sem ganho (5 e 6). Código da 6 revertido.

## Iteração 7 — detalhe

- Cópia nova `/tmp/askesis-iter7`, 329 avisos conferidos antes.
- Nested unknown: 6 mantidos, 63 revertidos no passe; 18,9s.
- Prova final: lint 150/0, tsc verde, suíte 678/678. Testes 102→96.
- Tempo determinístico 91,2s. Projetado 541s ≤ 840s.
- Coordenação seguinte: adotar a combinação da faixa A (checker + este passe) como base, porque A mediu 146.

## Iteração 8 — detalhe

- Base: `6580139` da faixa A (136 avisos) + cherry-pick da iteração 7 (`any` aninhado → `unknown`).
- Cópia nova `/tmp/askesis-a136-iter7`, 329 avisos conferidos antes.
- Nested unknown no passe de teste: 5 mantidos. Final **131**/0, abaixo de 136.
- tsc verde, suíte 678/678, 139,8s determinísticos. Projetado 533s ≤ 840s.
- Testes restantes: 88. Produção: 43. Esta vira a nova melhor base.

## Iteração 9 — detalhe

- Cópia nova `/tmp/askesis-iter9`, 329 avisos conferidos antes.
- Partial/união + window: 15 mantidos. Final **116**/0.
- tsc verde, suíte 678/678, 139,1s. Projetado 487s ≤ 840s.
- Testes 88→73. `push.test.ts` 6→2. `dataMerge.test.ts` 16→12.
- `as unknown as T`: delta +54 no repositório (inclui casts da base A).

## Iteração 10 — detalhe

- Cópia nova `/tmp/askesis-iter10`, 329 avisos conferidos antes.
- Alias de import: o isolamento reverteu o grupo de `i18n.test.ts` (continua 9).
- SW: `match(chave: any)` virou `unknown`; swNavigation 8→7. Pentest continua 11.
- Final **115**/0, tsc verde, suíte 678/678, 140,6s. Projetado 486s ≤ 840s.
- `as unknown as T` no Askesis após a corrida: **73** ocorrências em 18 arquivos `.ts` (sem `node_modules`).

## Iteração 11 — detalhe

- Log da faixa D em `adda7fcf` ainda não tinha o sha combinado; a medição
  `adda7fcf` + `f533087` reproduziu **96** avisos, tsc verde, 678/678, 188,8s.
- O sha publicado depois é `fa9f7fe6`. HEAD desta faixa (`9b9c95ad`, alias/SW)
  sobre o mesmo lote D continuou 96: `importAlias` manteve 0.
- Cópia nova `/tmp/askesis-combo-new`, 329 avisos conferidos antes.
- Passe contextual de teste: 7 mantidos, 100 revertidos no passe de teste; 24,8s.
- Final **89**/0, abaixo de 96. tsc app+testes verde, suíte 678/678.
- Tempo determinístico 195,6s. Projetado 463s ≤ 840s.
- `as unknown as T` no Askesis após a corrida: **68**.
- A faixa C mediu 87 sobre a mesma base, importando tipos do projeto; esta
  faixa não repetiu import. A faixa B mediu 95 em `cloud.ts`.

## Veredito final

A demanda **não fechou**. Melhor resultado desta faixa: **89 avisos / 0 erros**,
abaixo da base combinada 96, com typecheck app+testes verde e suíte 678/678.
Tempo determinístico 195,6s; projeção com robô a 3s/aviso ≈ 463s ≤ 840s.
Selo humano não forjado. Sem merge.

Configuração vencedora: base combinada `fa9f7fe6` + reescrita contextual de
teste da iteração 11. O 115 da base A deixou de ser o menor final desta faixa.

Restam 49 avisos em teste e 40 em produção. Maiores grupos de teste:
pentest 9, `dataMerge.test.ts` 8, exportFiltering 4, scenario-4 4.
Produção: `services/cloud.ts` 22.

### Lista focal restante (89)

- i18n.test.ts:13 — `getTimeOfDayName: any`, `setLanguage: any`
- listeners/notifications.test.ts:165 — `} as any`
- listeners/overscroll.ts:24, 230 — `(container as any)`
- render/dom.ts:66, 189 — `innerHTML`
- services/HabitService.test.ts:445 — `as any`
- services/analysis.ts:157 — `runWorkerTask<any>`
- services/cloud.ts:73-706 — 22 avisos de produção
- services/dataMerge.test.ts:546, 600, 615, 810, 816, 1064, 1135, 1138
- services/exportFiltering.test.ts:27, 31, 50, 51
- services/habitActions.test.ts:316, 366, 402
- services/habitActions/aiAnalysis.ts:115
- services/habitActions/deletion.ts:50, 82
- services/habitActions/io.ts:27, 29, 31, 76
- services/importExport.test.ts:77 — `(loadState as any).mock`
- services/persistence.ts:131, 338, 429
- services/persistenceRecovery.test.ts:56, 66, 78
- services/push.test.ts:19, 26
- services/push.ts:104, 112
- services/quoteEngine.test.ts:179
- services/selectors.ts:75
- tests/property/merge.property.test.ts:18 — 2 casts
- tests/pushWorker.test.ts:95
- tests/scenario-test-1-user-journey.test.ts:32 — `innerHTML`
- tests/scenario-test-3-security-pentest.test.ts:83, 219, 229, 247, 403, 404, 641, 659, 743
- tests/scenario-test-4-cloud-network-resilience.test.ts:272, 300, 764, 782
- tests/scenario-test-5-streak-graduation.test.ts:40, 41, 50
- tests/swNavigation.test.ts:20, 23, 45

O que foi podado: vi.mocked e fixture por contexto de uso (iterações 5 e 6);
alias/`unknown` de SW da iteração 10 não baixou o combo 96.
Não verificado: etapa de robô (sem chave); `./aegis check` falhou em erros
pré-existentes de typecheck/lint/suíte do próprio Aegis, fora dos arquivos
desta edição. Risco residual: 89 avisos e 68 `as unknown as T`; o dono decide
se esses casts contam como não enfraquecer a regra. O código do lote D não
entrou neste branch: a medição 89 usa o lote de `fa9f7fe6` e o passe de teste
deste commit.
