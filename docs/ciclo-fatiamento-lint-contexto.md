# Ciclo de fatiamento de lint — faixa A (tipo contextual)

Demanda: zerar avisos de lint no Askesis pré-lint (329 avisos, 0 erros, 43 arquivos),
sem enfraquecer regra, sem editar config, sem novo `eslint-disable`, com typecheck
app+testes e suíte 678/678 verdes. Faixa A: passe do checker com escada
tipo contextual → `unknown` → `as unknown as T` → helper local, e correção da medição.

Cópia isolada nova a cada iteração, a partir de `86a34935` (pai de `8d528d5`).
Selo humano não forjado. Robô fora deste ciclo (sem chave).

## Tabela

| Iter | Mudança no Aegis e porquê | Avisos lote / checker / final | `any` resolvidos | `as unknown as T` | tsc | suíte | Tempo lote / checker / prova / suíte / total | Reverts | Veredito |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Baseline com medição corrigida: contagem eslint no disco após lote e após checker; suíte só no fim; revert da prova contra a baseline em disco (não contra o disco já gravado). Sem isso a sessão em memória mentia o restante (176 vs 263) e a prova deixava typecheck vermelho. | 262 / 252 / 259 | 61 | 10 | verde | 678/678 | 30,8s / 34,8s / 13,0s / 16,9s / 108,1s | 548 | kept (baseline) |

Leitura da iteração 1: o lote contextual+unknown segurou pouco (329→262). O checker
baixou 262→252 no eslint, mas a prova final reverteu arquivos inteiros importados
pelo erro de `unknown` entre arquivos e o final voltou a 259. Typecheck e suíte
verdes, 108s. A maior perda restante desta faixa é o revert grosso da prova:
um `unknown` exportado derruba o arquivo todo, inclusive casts contextuais bons.

## Iteração 1 — detalhe

- Cópia: `/tmp/askesis-iter1`, HEAD `86a34935`, 329 avisos conferidos antes.
- Mecânico: 9 (disable não usado + innerHTML).
- Lote: 58 `any` mantidos (42 contextuais + 16 unknown) em 30,8s.
- Checker: 10 mantidos, 5 `as unknown as T`, 34,8s, sem timebox.
- Prova final: lint 259/0, tsc app+testes verde, suíte 678/678.
- `as unknown as T` no diff: 10 linhas. O dono decide se isso conta como não enfraquecer a regra.
- Hipótese original (≤60 avisos após o checker) ainda não vale: restam 259.
