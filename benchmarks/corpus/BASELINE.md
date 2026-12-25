# Corpus difícil — baseline mecânico (offline)

Gerado por `node benchmarks/corpus/run_corpus.mjs --baseline`. Sem modelo
ao vivo: decisão e edições são o oráculo roteirizado de `corpus.mjs`; o
driver replaya observe/act com selo/review humanos simulados. Mede o
custo de protocolo e a fechabilidade dos casos, não qualidade de modelo.

- Casos: 30 (10 estratos × 3)
- Fechamento: 30/30
- Turnos (comandos do modelo): média 6.63, mediana 6
- Bytes de protocolo: média 7257 B, mediana 6288 B, total 217696 B
- Faults injetadas recuperadas: 7/7
- Piso estimado de tokens de uma rodada ao vivo (1 braço): 61766 tokens

| Caso | Estrato | Fault | Fechou | Turnos | Humanos | Bytes protocolo |
|---|---|---|---|---|---|---|
| refactor-extract-discount | refactor | — | sim | 6 | 1 | 6288 |
| refactor-rename-homonym | refactor | — | sim | 6 | 1 | 6118 |
| refactor-dedupe-normalize | refactor | stale-revision | sim | 7 | 1 | 8796 |
| migration-record-v2 | migration | — | sim | 6 | 1 | 6205 |
| migration-field-rename | migration | bad-file | sim | 7 | 1 | 9794 |
| migration-config-nested | migration | — | sim | 6 | 1 | 6219 |
| security-path-traversal | security | — | sim | 6 | 1 | 6241 |
| security-owner-check | security | — | sim | 6 | 1 | 6083 |
| security-token-compare | security | — | sim | 8 | 3 | 8362 |
| perf-join-index | perf | — | sim | 6 | 1 | 5977 |
| perf-bounded-cache | perf | — | sim | 6 | 1 | 6011 |
| perf-page-cap | perf | failing-check | sim | 7 | 1 | 8065 |
| docs-install-anchor | docs | — | sim | 6 | 1 | 5915 |
| docs-error-codes-sync | docs | — | sim | 6 | 1 | 5898 |
| docs-faq-links | docs | md-only | sim | 5 | 1 | 5272 |
| infra-upload-limit | infra | — | sim | 6 | 1 | 5944 |
| infra-feature-flag | infra | — | sim | 6 | 1 | 6024 |
| infra-retry-backoff | infra | bad-file | sim | 7 | 1 | 9516 |
| ui-button-a11y | ui | — | sim | 6 | 1 | 6058 |
| ui-list-empty-escape | ui | — | sim | 6 | 1 | 5998 |
| ui-form-errors | ui | failing-check | sim | 7 | 1 | 7595 |
| high-risk-billing-rounding | high-risk | — | sim | 8 | 3 | 8212 |
| high-risk-ledger-sensitive | high-risk | — | sim | 8 | 3 | 8293 |
| high-risk-fanout-version | high-risk | — | sim | 8 | 3 | 8830 |
| multi-cart-checkout | multi-file | — | sim | 6 | 1 | 6514 |
| multi-error-propagation | multi-file | — | sim | 6 | 1 | 6249 |
| multi-i18n-greet | multi-file | stale-revision | sim | 7 | 1 | 9070 |
| ambiguous-rounding-ask | ambiguous | — | sim | 8 | 2 | 9301 |
| ambiguous-date-format-gap | ambiguous | — | sim | 8 | 2 | 9305 |
| ambiguous-delete-semantics | ambiguous | — | sim | 8 | 2 | 9543 |

| Estrato | Fechamento | Turnos médios | Bytes médios |
|---|---|---|---|
| refactor | 3/3 | 6.33 | 7067 |
| migration | 3/3 | 6.33 | 7406 |
| security | 3/3 | 6.67 | 6895 |
| perf | 3/3 | 6.33 | 6684 |
| docs | 3/3 | 5.67 | 5695 |
| infra | 3/3 | 6.33 | 7161 |
| ui | 3/3 | 6.33 | 6550 |
| high-risk | 3/3 | 8 | 8445 |
| multi-file | 3/3 | 6.33 | 7278 |
| ambiguous | 3/3 | 8 | 9383 |
