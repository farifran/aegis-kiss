# Corpus difícil — baseline mecânico (offline)

Gerado por `node benchmarks/corpus/run_corpus.mjs --baseline`. Sem modelo
ao vivo: decisão e edições são o oráculo roteirizado de `corpus.mjs`; o
driver replaya observe/act com selo/review humanos simulados. Mede o
custo de protocolo e a fechabilidade dos casos, não qualidade de modelo.

- Casos: 30 (10 estratos × 3)
- Fechamento: 30/30
- Turnos (comandos do modelo): média 6.67, mediana 6
- Bytes de protocolo: média 8037 B, mediana 6907 B, total 241118 B
- Faults injetadas recuperadas: 7/7
- Piso estimado de tokens de uma rodada ao vivo (1 braço): 67622 tokens

| Caso | Estrato | Fault | Fechou | Turnos | Humanos | Bytes protocolo |
|---|---|---|---|---|---|---|
| refactor-extract-discount | refactor | — | sim | 6 | 1 | 6811 |
| refactor-rename-homonym | refactor | — | sim | 6 | 1 | 6891 |
| refactor-dedupe-normalize | refactor | stale-revision | sim | 7 | 1 | 10629 |
| migration-record-v2 | migration | — | sim | 6 | 1 | 6765 |
| migration-field-rename | migration | bad-file | sim | 7 | 1 | 11421 |
| migration-config-nested | migration | — | sim | 6 | 1 | 6754 |
| security-path-traversal | security | — | sim | 6 | 1 | 6767 |
| security-owner-check | security | — | sim | 6 | 1 | 6660 |
| security-token-compare | security | — | sim | 8 | 3 | 8882 |
| perf-join-index | perf | — | sim | 6 | 1 | 6586 |
| perf-bounded-cache | perf | — | sim | 6 | 1 | 6647 |
| perf-page-cap | perf | failing-check | sim | 7 | 1 | 7878 |
| docs-install-anchor | docs | — | sim | 6 | 1 | 6630 |
| docs-error-codes-sync | docs | — | sim | 6 | 1 | 6614 |
| docs-faq-links | docs | md-only | sim | 5 | 1 | 5831 |
| infra-upload-limit | infra | — | sim | 6 | 1 | 6832 |
| infra-feature-flag | infra | — | sim | 6 | 1 | 6712 |
| infra-retry-backoff | infra | bad-file | sim | 7 | 1 | 11214 |
| ui-button-a11y | ui | — | sim | 6 | 1 | 6665 |
| ui-list-empty-escape | ui | — | sim | 6 | 1 | 6591 |
| ui-form-errors | ui | failing-check | sim | 7 | 1 | 7662 |
| high-risk-billing-rounding | high-risk | — | sim | 8 | 3 | 8825 |
| high-risk-ledger-sensitive | high-risk | — | sim | 8 | 3 | 8881 |
| high-risk-fanout-version | high-risk | — | sim | 8 | 3 | 9483 |
| multi-cart-checkout | multi-file | — | sim | 6 | 1 | 7068 |
| multi-error-propagation | multi-file | — | sim | 6 | 1 | 6907 |
| multi-i18n-greet | multi-file | stale-revision | sim | 7 | 1 | 10852 |
| ambiguous-rounding-ask | ambiguous | — | sim | 8 | 2 | 9634 |
| ambiguous-date-format-gap | ambiguous | — | sim | 9 | 2 | 12214 |
| ambiguous-delete-semantics | ambiguous | — | sim | 8 | 2 | 9812 |

| Estrato | Fechamento | Turnos médios | Bytes médios |
|---|---|---|---|
| refactor | 3/3 | 6.33 | 8110 |
| migration | 3/3 | 6.33 | 8313 |
| security | 3/3 | 6.67 | 7436 |
| perf | 3/3 | 6.33 | 7037 |
| docs | 3/3 | 5.67 | 6358 |
| infra | 3/3 | 6.33 | 8253 |
| ui | 3/3 | 6.33 | 6973 |
| high-risk | 3/3 | 8 | 9063 |
| multi-file | 3/3 | 6.33 | 8276 |
| ambiguous | 3/3 | 8.33 | 10553 |
