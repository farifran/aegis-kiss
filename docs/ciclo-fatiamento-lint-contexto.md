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
| 7 | `catch (e: any)` → `unknown`. Classe ainda não tentada nas logs lidas. | 225 / 216 / 159 | 161 | 43 | verde | 678/678 | 41,0s / 36,9s / 13,1s / 17,2s / 126,1s | 126 + 159×2,5 ≈ 524s | — | discarded: final igual a 159; commit revertido |
| 8 | Cherry-pick da versão mais nova do passe de teste da faixa E (vínculo de módulo + fakes estruturais), depois do checker contextual. A faixa E sozinha estava em 156; a combinação mediu 146. | 225 / 216 / 146 | 174 | 43 | verde | 678/678 | 38,5s / 37,7s / 13,1s / 17,1s / 127,8s | 128 + 146×2,5 ≈ 493s | — | kept |
| 9 | Produção: innerHTML com alvo pontuado (`document.body`) e queda de `(x as any).prop` quando `prop` já existe no tipo aparente. Faixa D ainda não anotou sha de lote ≤127. | 224 / 215 / 141 | 178 | 43 | verde | 678/678 | 37,0s / 35,9s / 12,6s / 16,8s / 125,6s | 126 + 141×2,5 ≈ 478s | 6 no passe de produção | kept |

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

## Iteração 7 — detalhe

- Cópia nova `/tmp/askesis-iter7`. Final 159, igual à iteração 6. Descartada e revertida.
- O lote já não via os 6 catches como ganho líquido depois do isolamento.

## Iteração 8 — detalhe

- Cópia nova `/tmp/askesis-iter8`, 329 avisos conferidos antes.
- Lote 225, checker 216, passe de teste 143, final 146 após prova.
- tsc verde, suíte 678/678, 127,8s. `as unknown as T`: 43. O dono decide se isso conta como não enfraquecer a regra.
- Projeção ≈ 493s ≤ 840s só com robô otimista a 2,5s/aviso. Robô não rodou (sem chave).
- Melhor configuração desta faixa: medição no disco + drop-cast + rodadas contextuais + revert por linha + passe de teste da faixa E (até fakes/vínculo).

## Iteração 9 — detalhe

- Cópia nova `/tmp/askesis-iter9`, 329 avisos conferidos antes.
- Mecânico 10 (innerHTML de `document.body` resolvido). Passe de produção: 4 mantidos, 6 revertidos, 2,1s.
- Final 141, tsc verde, suíte 678/678, 125,6s. Projeção ≈ 478s ≤ 840s.
- Restam casts de produção em propriedade inexistente (`_loaded`, `__overscroll_attached`, `sync`) ou escrita readonly (`habits`, `dailyData`, `mode`/`times`/`frequency`).
- Faixa D ainda em 260, sem sha de lote ≤127. Sem cherry-pick.

## Veredito

Não fechou. Lint final 146/0, tsc app+testes verde, suíte 678/678, tempo determinístico 127,8s.
A hipótese de que só a escada contextual zeraria o restante foi refutada.
A meta de 840s ponta a ponta ainda depende do robô fechar 146 avisos no tempo restante (~712s).
Selo humano não forjado. Tokens/chamadas/custo de robô: 0.

## Lista focal restante (melhor corrida, iteração 8)

O checker não resolveu estes sítios com tipo contextual usável que compile.
O robô, quando houver chave, deve partir desta lista.

- `i18n.test.ts:11` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `i18n.test.ts:11` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `i18n.test.ts:11` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `i18n.test.ts:12` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `i18n.test.ts:12` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `i18n.test.ts:12` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `i18n.test.ts:13` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `i18n.test.ts:13` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `i18n.test.ts:13` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `listeners/notifications.test.ts:165` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `listeners/overscroll.ts:24` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `listeners/overscroll.ts:50` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `listeners/overscroll.ts:60` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `listeners/overscroll.ts:230` — catch any: unknown exige narrowing que o corpo ainda não tem
- `services/HabitService.test.ts:445` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/analysis.ts:63` — any restante sem candidato da escada que passe na prova
- `services/analysis.ts:157` — any restante sem candidato da escada que passe na prova
- `services/api.ts:47` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/api.ts:48` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/cloud.test.ts:35` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.test.ts:216` — any restante sem candidato da escada que passe na prova
- `services/cloud.ts:73` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:84` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:97` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:123` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/cloud.ts:124` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/cloud.ts:314` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/cloud.ts:315` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/cloud.ts:316` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/cloud.ts:352` — any restante sem candidato da escada que passe na prova
- `services/cloud.ts:360` — any restante sem candidato da escada que passe na prova
- `services/cloud.ts:379` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/cloud.ts:381` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:386` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:414` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:414` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:415` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:478` — catch any: unknown exige narrowing que o corpo ainda não tem
- `services/cloud.ts:487` — catch any: unknown exige narrowing que o corpo ainda não tem
- `services/cloud.ts:585` — catch any: unknown exige narrowing que o corpo ainda não tem
- `services/cloud.ts:590` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/cloud.ts:614` — catch any: unknown exige narrowing que o corpo ainda não tem
- `services/cloud.ts:669` — catch any: unknown exige narrowing que o corpo ainda não tem
- `services/cloud.ts:706` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/dataMerge.test.ts:15` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/dataMerge.test.ts:17` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/dataMerge.test.ts:18` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/dataMerge.test.ts:546` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:600` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:615` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:810` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:816` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:843` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:984` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:994` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:1058` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/dataMerge.test.ts:1058` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/dataMerge.test.ts:1064` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:1135` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:1138` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge.test.ts:1143` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge/hydration.ts:40` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge/merge.ts:297` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge/merge.ts:313` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge/merge.ts:318` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/dataMerge/merge.ts:323` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/exportFiltering.test.ts:27` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/exportFiltering.test.ts:31` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/exportFiltering.test.ts:50` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/exportFiltering.test.ts:51` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/habitActions.test.ts:316` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/habitActions.test.ts:366` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/habitActions.test.ts:402` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/habitActions/aiAnalysis.ts:115` — any restante sem candidato da escada que passe na prova
- `services/habitActions/deletion.ts:50` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/habitActions/deletion.ts:82` — Record com any: valor do shard/mapa não tem tipo contextual único
- `services/habitActions/io.ts:27` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/habitActions/io.ts:29` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/habitActions/io.ts:31` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/habitActions/io.ts:43` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/habitActions/io.ts:76` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/importExport.test.ts:77` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/migration.test.ts:279` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/persistence.ts:131` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/persistence.ts:338` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/persistence.ts:429` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/persistenceRecovery.test.ts:56` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/persistenceRecovery.test.ts:66` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/persistenceRecovery.test.ts:78` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/push.test.ts:11` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/push.test.ts:12` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/push.test.ts:20` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/push.test.ts:21` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/push.test.ts:26` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `services/push.test.ts:29` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/push.test.ts:29` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/push.ts:104` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/push.ts:112` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/quoteEngine.test.ts:179` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/selectors.test.ts:34` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `services/selectors.ts:75` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/property/merge.property.test.ts:18` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/property/merge.property.test.ts:18` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/pushWorker.test.ts:95` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-1-user-journey.test.ts:32` — innerHTML restante; o mecânico não cobriu este sítio
- `tests/scenario-test-3-security-pentest.test.ts:65` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-3-security-pentest.test.ts:68` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:83` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:191` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:219` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:222` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:229` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-3-security-pentest.test.ts:247` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-3-security-pentest.test.ts:261` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:403` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:404` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:641` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-3-security-pentest.test.ts:659` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-3-security-pentest.test.ts:676` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-3-security-pentest.test.ts:743` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:755` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-3-security-pentest.test.ts:954` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-4-cloud-network-resilience.test.ts:50` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-4-cloud-network-resilience.test.ts:87` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-4-cloud-network-resilience.test.ts:87` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-4-cloud-network-resilience.test.ts:272` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-4-cloud-network-resilience.test.ts:300` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-4-cloud-network-resilience.test.ts:764` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-4-cloud-network-resilience.test.ts:782` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/scenario-test-5-streak-graduation.test.ts:40` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-5-streak-graduation.test.ts:41` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/scenario-test-5-streak-graduation.test.ts:50` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/swNavigation.test.ts:15` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/swNavigation.test.ts:20` — any restante sem candidato da escada que passe na prova
- `tests/swNavigation.test.ts:23` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/swNavigation.test.ts:30` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/swNavigation.test.ts:30` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/swNavigation.test.ts:31` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `tests/swNavigation.test.ts:41` — cast restante: tipo contextual/aparente não é atribuível ou o nome não está visível
- `tests/swNavigation.test.ts:44` — any restante sem candidato da escada que passe na prova
- `tests/swNavigation.test.ts:45` — any restante sem candidato da escada que passe na prova
- `tests/swNavigation.test.ts:50` — any restante sem candidato da escada que passe na prova
- `types/global.d.ts:12` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `types/global.d.ts:13` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `vitest.setup.ts:91` — anotação any: parâmetro/variável sem tipo contextual usável que compile
- `vitest.setup.ts:91` — anotação any: parâmetro/variável sem tipo contextual usável que compile
