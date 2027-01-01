# Ciclo de fatiamento de lint — faixa chamadores (call-site e uso)

Demanda: zerar avisos de lint no Askesis pré-lint (329 avisos, 0 erros, 43 arquivos),
sem enfraquecer regra, sem editar config, sem novo `eslint-disable`, com typecheck
app+testes e suíte 678/678 verdes. Faixa: inferir tipo pelo uso e por todos os
call sites (união de argumentos, leituras/escritas de propriedade, retornos).
Não é a escada de tipo contextual da faixa A (`cursor/ciclo-contexto`).

Cópia isolada nova a cada iteração, a partir de `86a34935` (pai de `8d528d5`).
Selo humano não forjado. Robô fora deste ciclo (sem chave).

Meta de ponta a ponta (Rafael, 11:36): no máximo 14 minutos (840s), incluindo
projeção da etapa de robô sobre os avisos restantes. Projeção padrão entre faixas: tempo determinístico + 2,5s por aviso restante.
Estimativa conservadora desta faixa, quando citada: + 12s por aviso restante.
Acima de 840s = reprovado.

## Tabela

| Iter | Ideia e porquê | Avisos lote / passe / final | `any` resolvidos | `as unknown as T` | tsc | suíte | Tempo lote / passe / prova / suíte / total | Ponta a ponta (proj.) | Reverts | Veredito |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Baseline da faixa: lote padrão (mecânico + queda de `as any` quando o tipo aparente já serve + tipo de call-site/uso/`unknown`) e passe de uso nos restantes. A sonda mostrou que a maior parte dos 205 `as any` some se o checker aceitar o tipo aparente; o resto difícil pede uso, não contexto. Tudo no mesmo lote, isolamento por diagnóstico. | 276 / 264 / 271 | 49 | 0 | verde | 678/678 | 38,4s / 32,6s / 15,0s / 19,3s / 120,2s | 3372s (reprovado: >840s) | 535 | mantida (baseline) |
| 2 | Rodadas separadas: primeiro só queda de `as any` (sem misturar `unknown`); depois até 4 rodadas de candidatos de uso/call-site, tentando o próximo tipo quando o anterior reverte. A perda da iteração 1 era o lote misturado, que devolvia 273/317. Faixa A passou a remover cast quando o tipo contextual cabe — aqui a queda continua só como lote, e o passe novo é a sequência de candidatos de uso. | 279 / 161 / 161 | 159 | 37 | verde | 678/678 | 8,7s / 63,1s / 7,7s / 18,6s / 114,8s | 2047s (reprovado: >840s) | 500 | mantida |
| 3 | Reusar, sem reimplementar, a visão mutável em teste da faixa E (`639a07ad`), aplicada no restante deste pipeline. Coordenação: esta faixa tinha o menor final (161), ainda acima do lote original (127) e do codemod (122). | 279 / 161 / 161 | 159 | 37 | verde | 678/678 | 7,6s / 61,4s + 5,1s visão / 7,1s / 17,9s / 113,8s | 2046s (12s) / 398s (2,5s) | 501 | descartada |
| 4 | Parâmetros e variáveis: união parcial dos chamadores e `unknown` quando o uso estreita (`payload` de `cloud.ts`, callbacks). Isolamento pelo intervalo da edição. A ideia baixou 161→159 no passe, mas a prova final devolveu arquivos e o lint subiu a 180. | 279 / 161 / 180 | 140 | 37 | verde | 678/678 | 7,5s / 61,0s + 26,9s narrow / 14,8s / 19,6s / 144,6s | 1880s (12s) / 595s (2,5s) | 560 | descartada |
| 9 | Base definitiva `fa9f7fe6` (96). Inferência por chamadores só em parâmetros e variáveis de `services/cloud.ts` e `services/persistenceRecovery.test.ts`, um a um, com diagnóstico do programa inteiro. | 170 / 96 / 95 | 1 | — | verde | 678/678 | 220,5s base / 52,9s chamadores / ~8s prova / 18,2s suíte / ~300s | ~300 + 95×2,5 ≈ 538s | 16 | mantida |

Leitura da iteração 1: prova verde em 120s, mas o lote misturou queda de cast com
`unknown` e isolou mal — 273 de 317 tentativas revertidas. Restam 180 casts e
34 parâmetros. A queda AST de todos os `as any` gera 102 erros de tipo (readonly,
propriedade extra, argumento), não os 12 da sonda com regex. Sem separar as
rodadas, o isolamento devolve quase todo `as any` de `dataMerge.test.ts`.
Maior perda desta faixa: cast cuja queda quebra tipo e ainda não recebe helper
de uso (visão mutável, propriedade extra, parâmetro do chamado).

## Iteração 1 — detalhe

- Cópia: `/tmp/askesis-cham-iter1`, HEAD `86a34935`, 329 avisos / tsc verde conferidos no pré-lint.
- Mecânico: 9 mantidos, 1 revertido (innerHTML multilinha em `scenario-test-1-user-journey.test.ts` ficou).
- Lote: 44 mantidos de 317, 38,4s; avisos 276.
- Passe de uso: 12 mantidos de 273, 32,6s; avisos 264.
- Prova final: lint 271/0, tsc app+testes verde, suíte 678/678. Recontagem eslint JSON: 271 avisos, 270 `any`, 1 innerHTML.
- Tempo determinístico 120,2s. Projeção ponta a ponta 3372s > 840s: meta de 14 min ainda reprovada.
- Faixa A na mesma hora: 329→259 em 108s com escada contextual; ideia diferente, não repetida aqui.

## Iteração 2 — detalhe

- Cópia nova `/tmp/askesis-cham-iter2`, 329 avisos conferidos antes.
- Queda isolada de cast: 41/204 mantidos, 8,7s; avisos 279. Isolamento ainda devolve a maioria dos casts que o checker não aceita sem helper.
- Passe de uso em 4 rodadas: 118 mantidos, 37 `as unknown as T`, 63,1s; avisos 161.
- Prova final: lint 161/0, tsc verde, suíte 678/678. Recontagem eslint JSON: 161 avisos, 160 `any`, 1 innerHTML.
- Tempo determinístico 114,8s. Projeção 12s/aviso restante: 2047s > 840s.
- Restam 67 casts, 34 parâmetros, 27 variáveis. `dataMerge.test.ts` 45. Maior perda: parâmetro/variável cujo uso aceitaria `unknown` ou união de call-site incompleta (`cloud.ts` payload, callbacks de teste).
- Faixa testes (visão mutável em teste) e faixa A (queda por tipo contextual) não foram repetidas como ideia desta iteração.
- Comparação: 161 ainda perde para o lote padrão original do RELATORIO.md (127) e para o codemod anterior (122).

## Iteração 3 — detalhe

- Cópia nova `/tmp/askesis-cham-iter3`, 329 avisos conferidos antes.
- Pipeline da iteração 2 intacto até o passe de uso: avisos 161, igual à iteração 2.
- Visão mutável reusada da faixa E: 1 sítio tentado, 0 mantido, 1 revertido, 5,1s. Avisos depois do passe: 161.
- Prova final única de tipos+suíte: lint 161/0, tsc app+testes verde, suíte 678/678. Recontagem eslint JSON: 161.
- Tempo determinístico 113,8s. Projeção 12s/aviso: 2046s > 840s.
- Motivo da descarte: avisos finais não caíram (161→161). O restante deste pipeline já não oferece `(x as any).campo` em teste com tipo aparente usável — o passe de uso/queda já tinha consumido ou deixado sítios cujo tipo aparente é `any`/`unknown`.
- Revert `5197f86a` desfaz o commit `56256ac5`; histórico preservado.
- Importação de tipos do projeto fica com a faixa C, como pedido.

## Iteração 4 — detalhe

- Cópia nova `/tmp/askesis-cham-iter4`, 329 avisos conferidos antes.
- Até o passe de uso: 161, igual à iteração 2.
- Passe unknown/chamadores: 61 tentativas, 4 mantidas, 57 revertidas, 26,9s; lint 159.
- Prova final: lint 180/0, tsc verde, suíte 678/678. Recontagem eslint JSON: 180.
- `cloud.ts` voltou `payload` e `type as any` ao estado pior que a iteração 2: a prova reverteu arquivos depois do passe.
- Tempo 144,6s. Projeção padrão 2,5s: 144,6 + 180×2,5 ≈ 595s. Conservadora 12s: ≈ 1880s.
- Descartada: final 180 pior que 161. Faixa D ainda em 260, sem sha ≤127.
- Revert `6e2a375d` desfaz o código de `22c84adc`; o log fica neste registro.

## Iteração 9 — detalhe

- Cópia nova `/tmp/askesis-cham-iter9`, HEAD `86a34935`, 329 avisos.
- Base combinada `fa9f7fe6 --combined`: 329→96, tsc verde, 220,5s. Heap 4096 MB.
- Passe focado: 1 mantido, 16 revertidos, 14 pulados, 52,9s.
- Recontagem eslint JSON: 95 avisos, 0 erros. tsc app+testes verde. Suíte 678/678.
- `services/cloud.ts` ainda concentra o restante (`payload: any` na linha 97, `Record<string, any>`, catches). `persistenceRecovery.test.ts` manteve 3 `any`.
- Projeção padrão ≈ 538s ≤ 840s. Mantida porque 95 < 96 com prova verde.

## Estado publicado agora (sem nova medição fechada)

O branch ficou sem push desde a iteração 4. Estado local ainda não commitado:
passe de chamadores um a um, bases intermediárias da A (146/136) e da E (116),
e uma sonda 96→95 sobre o combo D+E montado à mão. A remedição fresca dessa
sonda ainda rodava. Bloqueio já visto: o lote da D estoura o heap padrão do
Node (~2 GB); com `--max-old-space-size=4096` o lote fecha 170. Base definitiva
desta etapa: `fa9f7fe6` (96 avisos). Próximo foco exclusivo:
`services/cloud.ts` e `services/persistenceRecovery.test.ts`.
