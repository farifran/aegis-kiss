# Ciclo de fatiamento de lint — faixa lote

Demanda: zerar avisos de lint no Askesis pré-lint (329 avisos, 0 erros, 43 arquivos),
sem enfraquecer regra, sem editar config, sem novo `eslint-disable`, com typecheck
app+testes e suíte 678/678 verdes. Faixa: reconstruir e melhorar o lote
determinístico padrão. O script original (195/317 `any`, 329→127 em ~96s) não
existe mais; o desenho está em `docs/RELATORIO.md`, seção Braço lote-padrão.

Cópia isolada nova a cada iteração, a partir de `86a34935` (pai de `8d528d5`).
Selo humano não forjado. Robô fora deste ciclo (sem chave).

Meta de ponta a ponta (Rafael, 11:36): lote + demais passes + robô + prova final
em no máximo **840s**. Acima disso, reprovado. Projeção do robô: avisos finais ×
2,52s (ritmo de parede do braço um-arquivo-por-fatia, 153 avisos em 385,5s).

Prioridade desta faixa (coordenação): chegar a ≤127 avisos só com o lote, tsc e
678/678 verdes, ~100s. Commit isolado quando isso valer, para cherry-pick.

## Tabela

| Iter | Ideia e porquê | Avisos lote / passe / final | `any` resolvidos | `as unknown as T` | tsc | suíte | Tempo lote / prova / suíte / total | Ponta a ponta (proj.) | Reverts | Veredito |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Reconstrução incompleta do lote: mecânico, queda de cast, inferência contextual, Record→unknown, unknown. Isolamento por statement com fallback binário. Publicada cedo para as outras faixas verem o ponto de partida. Ainda longe de 127: unknown não segurou nada e o isolamento devolveu 474 tentativas. | 260 / — / 260 | 62 | 0 | verde | não rodada | 116,2s / 7,9s / — / 126,2s (sem suíte) | 126 + 260×2,52 ≈ 781s | 474 | incompleta |
| 2 | Por que unknown segurou 0 e o isolamento devolveu 474: aplicar unknown em lote quebra tipo; o fallback revertia o arquivo e depois o lote inteiro. Sonda: unknown ocorrência a ocorrência segura 116/319. Isolamento sequencial do fim para o começo, mais reparo tsc revertendo o arquivo do erro e os importados sujos (`payload: any`→`unknown` em `cloud.ts` quebrava o teste). Lote 170 < 225 da faixa A. Combo único com passes da A: 141. | 170 / 154+teste 141 / 170 | 152 | 19 (=pré) | verde | 678/678 | 107,9s / 8,0s / 19,5s / 140,2s | 140 + 170×2,52 ≈ 569s | 522 | mantida |
| 3 | Medição única: lote atual (170 < 224 da E) seguido dos passes de `f533087` (checker + prod + teste), sem reimplementar a faixa E. O lote sozinho continua 170; o combo fechou 96. | 170 / 154+147+96 / 96 | 226 | 68 | verde | 678/678 | 95,7s / 53,8s+14,9s+29,0s / 9,7s / 18,8s / 221,8s | 222 + 96×2,52 ≈ 464s | 522 no lote | mantida (medição) |
| 4 | Isolamento binário no lote, para tentar baixar os 95,7s. A corrida passou de 270s sem terminar. | — | — | — | — | — | >270s | — | — | descartada |
| 5 | Híbrido: reverter por statement e só então sequencial no resto. Lote 52s, mas 329→303; o statement devolveu demais. | 303 / — / 303 | 26 | — | verde | não rodada | 52,4s | — | 1046 | descartada |
| 6 | Reusar um único Language Service nos passes checker+prod+teste e pular lints intermediários. Final igual 96; tempo 223,9s contra 230,9s da base — ganho pequeno demais. | 170 / 96 / 96 | 226 | — | verde | 678/678 | 100,1s / … / 223,9s | 224 + 96×2,52 ≈ 466s | — | descartada |

Leitura da iteração 1: o lote reconstruído baixou 329→260, tsc verde, mas
ficou no mesmo patamar das reconstruções fracas das outras faixas (~262), não
no 127 do braço original. Unknown foi tentado e revertido por inteiro. Tempo
do lote 116s já passa dos ~100s. Suíte 678 ainda não medida nesta linha.
Maior perda: o lote não tenta o próximo candidato depois do revert, não infere
cadeia de uso/atribuição, e o unknown em lote quebra tipo e some.

Leitura da iteração 2: unknown passou a segurar 70 ocorrências. Lote 329→170,
abaixo dos 225 do lote da A, tsc verde, 678/678, 140s. Ainda acima de 127.
O reparo tsc devolveu `cloud.ts` inteiro porque `unknown` exportado quebrou
`analysis.test.ts`. Combo com checker+teste da A (d92ea12f) fechou 141 em
200s, tsc e suíte verdes — medição única, código da A não entrou neste branch.
Projeção 569s ≤ 840s. Maior perda restante: unknown em parâmetro exportado e
casts que o isolamento ainda devolve (522).

Leitura da iteração 3: o lote 170 já é mais forte que os 224 da E. Com os
passes de f533087 por cima, o final caiu a 96, abaixo dos 116 da E sozinha,
com tsc e 678/678 verdes em 222s. O lote ainda não chegou a 127 sozinho.

## BASE COMBINADA

Integração reproduzível neste branch: lote desta faixa + passes de
`cursor/ciclo-testes` @ `f533087` (checker, prod, teste), citados da origem.
Pipeline: `node lib/lib/lint_batch.mjs --root <cópia> --combined --suite`.

Medição da base (cópia `/tmp/askesis-lote-base`, 329 avisos conferidos):
lote 170, checker 154, prod 147, teste 96; tsc verde; 678/678; 230,9s.
Recontagem eslint JSON: 96 avisos, 93 `any`, 0 erros. Projeção ≈ 473s ≤ 840s.
**BASE COMBINADA sha: `fa9f7fe656679dc06ad47bbec616c0d8a26351e1`**
(`fa9f7fe6`). As outras faixas podem partir deste commit.

## Iteração 1 — detalhe

- Cópia: `/tmp/askesis-lote-iter1`, HEAD `86a34935`, 329 avisos conferidos antes.
- Mecânico: 7 (5 innerHTML vazio + 2 disable `no-new-func`).
- Queda de cast: 32. Inferência: 22. Record: 8. Unknown: 0.
- Recontagem eslint JSON no disco: 260 avisos, 257 `any`, 0 erros.
- tsc app+testes verde. Suíte não executada neste push incompleto.
- Logs lidos: faixa A iter 6 final 159 (lote deles ainda 225); faixa chamadores
  iter 2 final 161; faixa testes iter 3 final 168. Nenhuma chegou a 127 só no lote.

## Iteração 2 — detalhe

- Cópia: `/tmp/askesis-lote-iter2`, HEAD `86a34935`, 329 avisos conferidos antes.
- Diagnóstico da iteração 1: lote de `unknown` gera dezenas de erros; isolamento
  por statement não atribuía todos; fallback binário/arquivo zerava o ganho.
  Sonda no pré-lint: `unknown` um a um, do fim do arquivo para o começo, manteve
  116/319 em 22,5s. Em lote all-or-nothing por arquivo, só 7.
- Lote: 7 mecânico + 64 quedas de cast + 8 Record + 29 infer + 70 unknown = 178
  mantidos, 522 revertidos, 107,9s.
- Reparo tsc: erros só em `analysis.test.ts` (`payload` unknown). Reverteu
  `analysis.test.ts`, `analysis.ts`, `cloud.ts`, `persistence.ts`, `test-utils.ts`.
- Recontagem eslint JSON: 170 avisos, 167 `any`, 0 erros, 38 arquivos.
- tsc app+testes verde. Suíte vitest 678/678. `npm test` falha no guardrail de
  audit deste ambiente; a conta 678 é o vitest, como nos braços anteriores.
- Combo (cópia `/tmp/askesis-lote-iter2-combo`): mesmo lote 170; checker da A
  (`d92ea12f`) 16 mantidos, 154 avisos; passe de teste da A 13 mantidos; final
  141 avisos / 138 `any`, tsc verde, 678/678, 199,8s. Projeção ≈ 555s.
- Logs lidos antes: A iter 8 final 146 (lote 225); B iter 3 descartada 161;
  E iter 6 descartada 156; C iter 1 final 297.

## Iteração 3 — detalhe

- Cópia: `/tmp/askesis-lote-iter3`, HEAD `86a34935`, 329 avisos conferidos antes.
- Lote desta faixa: 329→170, igual à iteração 2 (95,7s). Já abaixo dos 224
  em que o lote da faixa E para.
- Passes de `cursor/ciclo-testes` @ `f533087`, sem cherry-pick neste branch:
  checker 16 mantidos (154 avisos), prod 7 (147), teste 51 (96).
- Recontagem eslint JSON: 96 avisos, 93 `any`, 0 erros, 28 arquivos.
- tsc app+testes verde. Suíte 678/678. Tempo total 221,8s.
- `as unknown as T`: 68 no fim do combo (a maior parte vem dos passes da E).
- Projeção ponta a ponta ≈ 464s ≤ 840s.
- Logs lidos: E iter 9 final 116 com lote 224; A avançou além de d92ea12f.
  Esta medição não reimplementa Partial/união/window da E.

## Iterações 4–6 — descartadas

- Iter 4: isolamento binário não terminou em 270s. Código não commitado.
- Iter 5: híbrido statement→sequencial ficou em 303 avisos. Revertido.
- Iter 6: um Language Service reusado manteve 96, ganho de só ~7s. Revertido.
- Melhor configuração permanece a BASE COMBINADA `fa9f7fe6`: lote sequencial
  + passes f533087, 96 avisos, tsc verde, 678/678.
