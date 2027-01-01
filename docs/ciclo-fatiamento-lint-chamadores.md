# Ciclo de fatiamento de lint — faixa chamadores (call-site e uso)

Demanda: zerar avisos de lint no Askesis pré-lint (329 avisos, 0 erros, 43 arquivos),
sem enfraquecer regra, sem editar config, sem novo `eslint-disable`, com typecheck
app+testes e suíte 678/678 verdes. Faixa: inferir tipo pelo uso e por todos os
call sites (união de argumentos, leituras/escritas de propriedade, retornos).
Não é a escada de tipo contextual da faixa A (`cursor/ciclo-contexto`).

Cópia isolada nova a cada iteração, a partir de `86a34935` (pai de `8d528d5`).
Selo humano não forjado. Robô fora deste ciclo (sem chave).

Meta de ponta a ponta (Rafael, 11:36): no máximo 14 minutos (840s), incluindo
projeção da etapa de robô sobre os avisos restantes. Projeção usada aqui:
tempo determinístico + 12s por aviso restante (ordem de grandeza do robô frio
por ponto). Acima de 840s = reprovado.

## Tabela

| Iter | Ideia e porquê | Avisos lote / passe / final | `any` resolvidos | `as unknown as T` | tsc | suíte | Tempo lote / passe / prova / suíte / total | Ponta a ponta (proj.) | Reverts | Veredito |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Baseline da faixa: lote padrão (mecânico + queda de `as any` quando o tipo aparente já serve + tipo de call-site/uso/`unknown`) e passe de uso nos restantes. A sonda mostrou que a maior parte dos 205 `as any` some se o checker aceitar o tipo aparente; o resto difícil pede uso, não contexto. Tudo no mesmo lote, isolamento por diagnóstico. | 276 / 264 / 271 | 49 | 0 | verde | 678/678 | 38,4s / 32,6s / 15,0s / 19,3s / 120,2s | 3372s (reprovado: >840s) | 535 | mantida (baseline) |
| 2 | Rodadas separadas: primeiro só queda de `as any` (sem misturar `unknown`); depois até 4 rodadas de candidatos de uso/call-site, tentando o próximo tipo quando o anterior reverte. A perda da iteração 1 era o lote misturado, que devolvia 273/317. Faixa A passou a remover cast quando o tipo contextual cabe — aqui a queda continua só como lote, e o passe novo é a sequência de candidatos de uso. | 279 / 161 / 161 | 159 | 37 | verde | 678/678 | 8,7s / 63,1s / 7,7s / 18,6s / 114,8s | 2047s (reprovado: >840s) | 500 | mantida |
| 3 | Reusar, sem reimplementar, a visão mutável em teste da faixa E (`639a07ad`), aplicada no restante deste pipeline. Coordenação: esta faixa tinha o menor final (161), ainda acima do lote original (127) e do codemod (122). | 279 / 161 / 161 | 159 | 37 | verde | 678/678 | 7,6s / 61,4s + 5,1s visão / 7,1s / 17,9s / 113,8s | 2046s (reprovado: >840s) | 501 | descartada |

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
