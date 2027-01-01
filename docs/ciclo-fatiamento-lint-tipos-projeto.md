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
| 3 | Base A `@6580139` (136). Passe pelo símbolo do checker, índice só do projeto, Language Service único, validação em memória, deslocamento do import e confirmação de que o trecho é exatamente `any`. Interface local estendida tentada nos casts de propriedade não declarada. | 136 / 122 / 122 | 14 no passe | 48 da base A | verde | 678/678 | A 144,6s / passe 37,9s / extend 2,7s / prova 8,2s / suíte 19,4s / 215,1s | 215 + 122×2,5 ≈ 520s | 45 | mantida |
| 4 | Base E `@f533087` (116) pedida no meio da medição; a corrida foi interrompida quando a base passou a ser o combo D+E (96). Sem número final. | — | — | — | — | — | interrompida | — | — | interrompida |
| 5 | Medição anterior ao sha publicado: combo montado à mão + passe de tipos + interface estendida. Não é a base `fa9f7fe6`. | 96 / 87 / 85 | 11 | 68 | verde | 678/678 | 249,8s | 462s | 43 | não adotada como base |
| 6 | Base publicada `fa9f7fe6` (96). Só o passe da iteração 3: símbolo do checker, import do tipo do projeto, posição segura. Sem passe de teste da E e sem `services/cloud.ts` (faixa B). Amostra sem suíte: 96→87, tsc verde, passe 25,8s. | 96 / 87 / 87 | 9 | 68 da base | verde | 678/678 | base 203,5s / passe 27,3s / prova 8,1s / suíte 19,5s / 261,5s | 262 + 87×2,5 ≈ 479s | 36 | mantida |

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
- Coordenação em seguida: adotar a combinação da faixa A como base. A faixa A fechou depois em 136 avisos (`6580139`).

## Causa do tempo da iteração 2 e plano (publicado antes de nova medição completa)

Causa: o passe levou 340,2s porque (1) o índice varreu `node_modules` e libs e ficou com 5576 nomes; (2) cada ocorrência reabria a coleta completa do programa; (3) o casamento por nome (`habits`/`state`) gerava candidatos demais; (4) depois do `import type`, o span antigo de `any` caiu no identificador seguinte e `habits` virou `AppStateStateits`, derrubando 10 testes.

Plano aplicado daqui em diante:
- índice só com tipos declarados no projeto, fora `node_modules`, `dist` e libs;
- um Language Service reutilizado, validação em memória, escrita uma vez;
- símbolo real do checker (`aliasSymbol`/`symbol`) em vez de casar por nome;
- depois do import, recalcular a linha pelo deslocamento e só substituir se o trecho for exatamente `any`;
- teto do passe ≈ 100s; a iteração 2 desse desenho lento não será reexecutada.

## Iteração 3 — detalhe

- Cópia nova `/tmp/askesis-iter3`, HEAD `86a34935`, 329 avisos conferidos antes.
- Base A `@6580139`: 136 avisos, reproduzida nesta cópia.
- Índice: 119 tipos do projeto. Passe: 14 mantidos (13 contextuais, 1 aparente), 6 imports, 45 revertidos, 37,9s.
- Interface estendida: 0 mantidos; os sítios `_loaded`, `__overscroll_attached` e `sync` continuam `as any` porque o cast está entre parênteses.
- Recontagem eslint JSON: 122 avisos, 122 `any`, 0 innerHTML, 26 arquivos. tsc verde. Suíte 678/678.
- Tempo determinístico 215,1s. Projeção ≈ 520s ≤ 840s. Abaixo de 136: mantida.
- Amostra conferida: `(local as any).habits` permanece `habits`; imports novos incluem `Habit`, `Frequency`, `WorkerTaskType`, `Quote`.

## Iteração 4 — detalhe

- Cópia `/tmp/askesis-iter4` iniciada sobre a base E (116). Interrompida quando a coordenação trocou a base para o combo D+E (96). Sem prova final.

## Iteração 5 — detalhe

- Amostra `/tmp/askesis-sample-de`: D 170, D+E 96, passe 9 + extend 2, final 85, tsc verde, sem suíte. Primeira tentativa OOM no lote D; repetida com heap 6 GiB.
- Cópia nova `/tmp/askesis-iter5`, HEAD `86a34935`, 329 avisos conferidos antes.
- Base combinada reproduzida: lote D 170, passes E até 96.
- Passe: 9 mantidos, 5 imports, 37 revertidos, 27,3s. Extend: 2 mantidos (`_loaded` leitura, `__overscroll_attached` leitura), 6,4s.
- Recontagem eslint JSON: 85 avisos, 82 `any`, 3 innerHTML, 25 arquivos. tsc verde. Suíte 678/678.
- Tempo determinístico 249,8s. Projeção ≈ 462s ≤ 840s. Abaixo de 96: mantida.
- Restam escritas `(script as any)._loaded = true`, `(container as any).__overscroll_attached = true` e `(reg as any).sync`.

## Iteração 6 — detalhe

- Amostra `/tmp/askesis-sample-f`: base `fa9f7fe6` reproduziu 96; passe 9 mantidos, final 87, tsc verde, 25,8s, sem suíte.
- Cópia nova `/tmp/askesis-iter6`, HEAD `86a34935`, 329 avisos conferidos antes.
- Base combinada: 96 avisos. Passe: 9 contextuais, 5 imports, 36 revertidos, 27,3s. `services/cloud.ts` intocado por este passe (22 avisos restantes lá).
- Recontagem eslint JSON: 87 avisos, 84 `any`, 3 innerHTML, 25 arquivos. tsc verde. Suíte 678/678.
- Tempo determinístico 261,5s. Projeção ≈ 479s ≤ 840s. Abaixo de 96: mantida.
