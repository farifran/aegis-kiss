# Corpus difícil — baseline mecânico (offline)

Gerado por `node benchmarks/corpus/run_corpus.mjs --baseline`. Sem modelo
ao vivo: decisão e edições são o oráculo roteirizado de `corpus.mjs`; o
driver replaya observe/act com selo/review humanos simulados. Mede o
custo de protocolo e a fechabilidade dos casos, não qualidade de modelo.

- Casos: 30 (10 estratos × 3)
- Fechamento: 30/30
- Turnos (comandos do modelo): média 6.67, mediana 6
- Bytes de protocolo: média 7631 B, mediana 6551 B, total 228922 B
- Faults injetadas recuperadas: 7/7
- Piso estimado de tokens de uma rodada ao vivo (1 braço): 64570 tokens

| Caso | Estrato | Fault | Fechou | Turnos | Humanos | Bytes protocolo |
|---|---|---|---|---|---|---|
| refactor-extract-discount | refactor | — | sim | 6 | 1 | 6551 |
| refactor-rename-homonym | refactor | — | sim | 6 | 1 | 6381 |
| refactor-dedupe-normalize | refactor | stale-revision | sim | 7 | 1 | 9279 |
| migration-record-v2 | migration | — | sim | 6 | 1 | 6468 |
| migration-field-rename | migration | bad-file | sim | 7 | 1 | 10277 |
| migration-config-nested | migration | — | sim | 6 | 1 | 6482 |
| security-path-traversal | security | — | sim | 6 | 1 | 6504 |
| security-owner-check | security | — | sim | 6 | 1 | 6346 |
| security-token-compare | security | — | sim | 8 | 3 | 8625 |
| perf-join-index | perf | — | sim | 6 | 1 | 6240 |
| perf-bounded-cache | perf | — | sim | 6 | 1 | 6274 |
| perf-page-cap | perf | failing-check | sim | 7 | 1 | 7984 |
| docs-install-anchor | docs | — | sim | 6 | 1 | 6178 |
| docs-error-codes-sync | docs | — | sim | 6 | 1 | 6161 |
| docs-faq-links | docs | md-only | sim | 5 | 1 | 5492 |
| infra-upload-limit | infra | — | sim | 6 | 1 | 6207 |
| infra-feature-flag | infra | — | sim | 6 | 1 | 6287 |
| infra-retry-backoff | infra | bad-file | sim | 7 | 1 | 9999 |
| ui-button-a11y | ui | — | sim | 6 | 1 | 6321 |
| ui-list-empty-escape | ui | — | sim | 6 | 1 | 6261 |
| ui-form-errors | ui | failing-check | sim | 7 | 1 | 7599 |
| high-risk-billing-rounding | high-risk | — | sim | 8 | 3 | 8475 |
| high-risk-ledger-sensitive | high-risk | — | sim | 8 | 3 | 8556 |
| high-risk-fanout-version | high-risk | — | sim | 8 | 3 | 9093 |
| multi-cart-checkout | multi-file | — | sim | 6 | 1 | 6777 |
| multi-error-propagation | multi-file | — | sim | 6 | 1 | 6512 |
| multi-i18n-greet | multi-file | stale-revision | sim | 7 | 1 | 9553 |
| ambiguous-rounding-ask | ambiguous | — | sim | 8 | 2 | 9702 |
| ambiguous-date-format-gap | ambiguous | — | sim | 9 | 2 | 12394 |
| ambiguous-delete-semantics | ambiguous | — | sim | 8 | 2 | 9944 |

| Estrato | Fechamento | Turnos médios | Bytes médios |
|---|---|---|---|
| refactor | 3/3 | 6.33 | 7404 |
| migration | 3/3 | 6.33 | 7742 |
| security | 3/3 | 6.67 | 7158 |
| perf | 3/3 | 6.33 | 6833 |
| docs | 3/3 | 5.67 | 5944 |
| infra | 3/3 | 6.33 | 7498 |
| ui | 3/3 | 6.33 | 6727 |
| high-risk | 3/3 | 8 | 8708 |
| multi-file | 3/3 | 6.33 | 7614 |
| ambiguous | 3/3 | 8.33 | 10680 |
