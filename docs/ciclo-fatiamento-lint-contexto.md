# Ciclo de fatiamento de lint — faixa A (tipo contextual)

Demanda: zerar avisos de lint no Askesis pré-lint (329 avisos, 0 erros, 43 arquivos),
sem enfraquecer regra, sem editar config, sem novo `eslint-disable`, com typecheck
app+testes e suíte 678/678 verdes. Faixa A: passe do checker com escada
tipo contextual → `unknown` → `as unknown as T` → helper local, e correção da medição.

Cópia isolada nova a cada iteração, a partir de `86a34935` (pai de `8d528d5`).
Selo humano não forjado. Robô fora deste ciclo (sem chave).

Meta de ponta a ponta (Rafael, 11:36): lote + checker + robô + prova final em
no máximo **840s**. Acima disso, reprovado. Projeção do robô, enquanto ele não
roda: avisos finais × 2,5s (ritmo de parede do braço um-arquivo-por-fatia,
153 avisos em 385,5s). Essa projeção é otimista: o restante difícil já travou
robô frio em braços anteriores.

## Tabela

| Iter | Mudança no Aegis e porquê | Avisos lote / checker / final | `any` resolvidos | `as unknown as T` | tsc | suíte | Tempo lote / checker / prova / suíte / total | Projeção ponta a ponta | Reverts | Veredito |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Baseline com medição corrigida: contagem eslint no disco após lote e após checker; suíte só no fim; revert da prova contra a baseline em disco. Sem isso a sessão mentia o restante e a prova deixava typecheck vermelho. | 262 / 252 / 259 | 61 | 10 | verde | 678/678 | 30,8s / 34,8s / 13,0s / 16,9s / 108,1s | 108 + 259×2,5 ≈ 756s | 548 | kept (baseline) |
| 2 | Revert da prova por linha, não por arquivo: um `unknown` exportado derrubava o arquivo inteiro e devolvia casts contextuais bons (252→259). Ideia distinta da medição. | 262 / 252 / 255 | 65 | 10 | verde | 678/678 | 33,2s / 37,6s / 13,0s / 17,8s / 115,6s | 116 + 255×2,5 ≈ 753s | 548 | kept |
| 3 | Rodadas extras do tipo contextual: cada ocorrência tenta o 2º–4º candidato inferido, não só o primeiro. A perda restante era a escada parar no primeiro nome. | 260 / 250 / 253 | 67 | 10 | verde | 678/678 | 36,6s / 39,9s / 13,2s / 17,1s / 120,3s | 120 + 253×2,5 ≈ 753s | — | kept |
| 4 | Remover `as any` quando o tipo da expressão já é atribuível ao contextual. Sonda: 49/204 casts. Classe nova, não um ajuste da rodada anterior. | 225 / 216 / 219 | 101 | 11 | verde | 678/678 | 36,9s / 37,6s / 13,2s / 17,1s / 118,3s | 118 + 219×2,5 ≈ 666s | — | kept |
| 5 | Helper local `(x as any).prop` → `(x as T & { prop: unknown })`. Não repetiu a visão mutável da faixa de testes. | 225 / 216 / 219 | 101 | 11 | verde | 678/678 | 37,8s / 34,4s / 13,4s / 17,4s / 117,2s | 117 + 219×2,5 ≈ 665s | — | discarded: final igual a 219, sem ganho; commit revertido |
| 6 | Cherry-pick do passe de teste vencedor da faixa E (visão mutável + fixture + cast redundante em teste), aplicado depois do checker contextual. Não é ideia nova desta faixa; é baseline melhor já medida em outra linha (169). | 225 / 216 / 159 | 161 | 43 | verde | 678/678 | 37,2s / 35,7s / 13,0s / 16,8s / 120,4s | 120 + 159×2,5 ≈ 518s | — | kept |

Leitura da iteração 2: o final caiu de 259 para 255 com prova verde e tempo
quase igual (+7s). O checker ainda só segura 10 ocorrências; a maior perda
restante desta faixa é a escada tentar só o primeiro tipo contextual de cada
ocorrência. 254 `any` e 1 innerHTML restam. Projeção ~753s cabe em 840s só
se o robô repetir o ritmo otimista; o restante difícil ainda não foi fechado
pelo robô neste ciclo.

## Iteração 1 — detalhe

- Cópia: `/tmp/askesis-iter1`, HEAD `86a34935`, 329 avisos conferidos antes.
- Mecânico: 9. Lote: 58 `any`. Checker: 10, sendo 5 `as unknown as T`.
- Prova final reverteu arquivo inteiro: checker 252, final 259.
- tsc verde, suíte 678/678, 108,1s.

## Iteração 2 — detalhe

- Cópia nova `/tmp/askesis-iter2`, 329 avisos conferidos antes.
- Mesmo lote 262 e checker 252; prova final 255 (recuperou 4 avisos vs iter 1).
- tsc verde, suíte 678/678, 115,6s. `as unknown as T`: 10 linhas no diff.

## Iteração 3 — detalhe

- Cópia nova `/tmp/askesis-iter3`, 329 avisos conferidos antes.
- Lote 260, checker 250, final 253. Ganho pequeno (255→253) com prova verde.
- Tempo 120,3s (+5s). Projeção ≈ 753s, dentro de 840s.
- Checker ainda segura só 10: o próximo candidato contextual quase não existia.
  Sonda no pré-lint: 49 de 204 `as any` já são atribuíveis ao tipo contextual
  e poderiam perder o cast inteiro — classe ainda não tentada.

## Iteração 4 — detalhe

- Cópia nova `/tmp/askesis-iter4`, 329 avisos conferidos antes.
- Lote 225, checker 216, final 219. Ganho real (253→219), tempo 118,3s.
- tsc verde, suíte 678/678. `as unknown as T`: 11. Projeção ≈ 666s, dentro de 840s.
- Melhor configuração até aqui: drop-cast + rodadas contextuais + revert por linha.

## Iteração 5 — detalhe

- Cópia nova `/tmp/askesis-iter5`. Final 219, igual à iteração 4. Descartada e revertida.

## Iteração 6 — detalhe

- Cópia nova `/tmp/askesis-iter6`, 329 avisos conferidos antes.
- Lote 225, checker 216, passe de teste 156, final 159 após prova.
- tsc verde, suíte 678/678, 120,4s. `as unknown as T`: 43.
- Projeção ≈ 518s ≤ 840s com robô a 2,5s/aviso. Ainda restam 158 `any` e 1 innerHTML.
- Logs lidos antes: faixa testes iter 3 = 168; faixa chamadores iter 2 = 161. Esta combinação ficou abaixo das duas.
