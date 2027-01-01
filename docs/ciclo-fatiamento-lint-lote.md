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

Leitura da iteração 1: o lote reconstruído baixou 329→260, tsc verde, mas
ficou no mesmo patamar das reconstruções fracas das outras faixas (~262), não
no 127 do braço original. Unknown foi tentado e revertido por inteiro. Tempo
do lote 116s já passa dos ~100s. Suíte 678 ainda não medida nesta linha.
Maior perda: o lote não tenta o próximo candidato depois do revert, não infere
cadeia de uso/atribuição, e o unknown em lote quebra tipo e some.

## Iteração 1 — detalhe

- Cópia: `/tmp/askesis-lote-iter1`, HEAD `86a34935`, 329 avisos conferidos antes.
- Mecânico: 7 (5 innerHTML vazio + 2 disable `no-new-func`).
- Queda de cast: 32. Inferência: 22. Record: 8. Unknown: 0.
- Recontagem eslint JSON no disco: 260 avisos, 257 `any`, 0 erros.
- tsc app+testes verde. Suíte não executada neste push incompleto.
- Logs lidos: faixa A iter 6 final 159 (lote deles ainda 225); faixa chamadores
  iter 2 final 161; faixa testes iter 3 final 168. Nenhuma chegou a 127 só no lote.
