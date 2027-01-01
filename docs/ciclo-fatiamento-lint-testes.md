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
