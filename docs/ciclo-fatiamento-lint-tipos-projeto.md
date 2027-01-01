# Ciclo de fatiamento de lint — faixa tipos do projeto

Demanda: zerar avisos de lint no Askesis pré-lint (329 avisos, 0 erros, 43 arquivos),
sem enfraquecer regra, sem editar config, sem novo `eslint-disable`, com typecheck
app+testes e suíte 678/678 verdes. Faixa: reusar tipos já declarados no projeto
(interfaces/aliases exportados, DOM/lib e tipos de biblioteca), casar cada `any`
com um nome existente por forma/uso/nome, importar o tipo real em vez de sintetizar
outro, e usar `satisfies`/genéricos quando couber.

Cópia isolada nova a cada iteração, a partir de `86a34935` (pai de `8d528d5`).
Selo humano não forjado. Robô fora deste ciclo (sem chave).

Meta de ponta a ponta (Rafael, 11:36): lote + passe + robô + prova final em no
máximo **840s**. Acima disso, reprovado. Projeção do robô: avisos finais × 2,5s
(ritmo de parede do braço um-arquivo-por-fatia). Essa projeção é otimista: o
restante difícil já travou robô frio em braços anteriores.

O lote padrão (mecânico + tipo aparente/contextual/`unknown`) não estava no branch
de partida; foi reconstruído nesta faixa só como motor, sem a escada contextual
nem o passe de call-site das outras faixas.

## Tabela

| Iter | Ideia e porquê | Avisos lote / passe / final | `any` resolvidos | `as unknown as T` | tsc | suíte | Tempo lote / passe / prova / suíte / total | Ponta a ponta (proj.) | Reverts | Veredito |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Baseline da faixa: lote padrão e passe que indexa tipos declarados, casa `any` restante por alias/nome/propriedades e importa o nome real. A sonda no pré-lint mostrou 160/204 casts com tipo aparente nomeável (`AppState`, `HabitSchedule`, `HTMLScriptElement`). | 297 / 297 / 297 | 25 | 0 | verde | 678/678 | ~22s / ~6s / ~8s / ~18s / 54,1s | 54 + 297×2,5 ≈ 797s | 180 no passe | mantida (baseline) |
| 2 | Isolar o passe por ocorrência e tentar o tipo aparente/contextual/nome com import. A perda da iteração 1 era o lote do passe reverter 180/180. Índice ainda puxou 5576 nomes porque `node_modules` cai dentro da raiz. | 297 / 272 / 272 | 50 | 0 | verde | 668/678 (10 falhas) | 19,8s / 340,2s / 7,0s / 18,0s / 388,0s | 388 + 272×2,5 ≈ 1068s (reprovado: >840s) | 305 | descartada |

Leitura da iteração 1: prova verde em 54s, mas o lote segurou pouco (329→297) e o
passe de tipos do projeto manteve 0 de 180 candidatos. O índice puxou 5576 nomes
(incluindo lib DOM), o casamento `source`→`Source` ficou ambíguo, e o isolamento
em lote reverteu o passe inteiro. A maior perda desta faixa é o passe não
conseguir aplicar o tipo aparente nomeado com import: 160 casts ainda têm
`AppState`/`Habit`/`Frequency` visíveis no checker e continuam `as any`.
Projeção ≈ 797s cabe em 840s só com robô otimista; o restante 297 ainda não fecha.

## Iteração 1 — detalhe

- Cópia: `/tmp/askesis-iter1`, HEAD `86a34935`, 329 avisos / 0 erros / 43 arquivos conferidos antes.
- Mecânico: 7 (2 disable não usados + 5 innerHTML vazios). Restam 3 innerHTML.
- Lote: 22 inferidos + 3 `unknown` mantidos; avisos 297. Recontagem eslint JSON: 294 `any` + 3 innerHTML.
- Passe de tipos do projeto: índice 5576, 180 tentativas, 0 mantidas, 180 revertidas; avisos 297.
- Prova final: lint 297/0, tsc app+testes verde, suíte 678/678.
- `as unknown as T` novo: 0.
- Tempo determinístico 54,1s. Estimativa de robô 742,5s. Projetado ≈ 797s ≤ 840s.
- Outras faixas no mesmo momento: contextual 219, testes 169, chamadores 271. Ideias distintas, não repetidas aqui.

## Iteração 2 — detalhe

- Cópia nova `/tmp/askesis-iter2`, HEAD `86a34935`, 329 avisos conferidos antes.
- Mesmo lote 297. Passe: 43 mantidos (15 contextuais, 20 aparentes, 8 por nome), 9 imports, 305 revertidos, 340s.
- Recontagem eslint JSON: 272 avisos, 269 `any`, 3 innerHTML. tsc verde.
- Suíte 668/678: 10 falhas em `dataMerge.test.ts`. O import deslocou o arquivo e a troca de `any` caiu no identificador vizinho (`habits` virou `AppStateStateits`).
- Tempo determinístico 388,0s. Projeção ≈ 1068s > 840s. Suíte vermelha: descartada e revertida.
- Coordenação em seguida: adotar a combinação da faixa A (iteração 8, 146 avisos) como base.
