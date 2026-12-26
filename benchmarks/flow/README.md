# Flow benchmarks — resumo e proveniência

JSONs brutos históricos removidos em 2026-12-22 (decisão de Rafael: limpar tudo o que for possível). Os arquivos permanecem recuperáveis no histórico Git até o commit `ca4cded`; hashes SHA-256 abaixo identificam exatamente o conteúdo removido.

## Números que sustentam as alegações

- Fatorial mecânico H1–H3 / pós-migração (120 execuções): compacto+close **7.203 B / 4 comandos** vs legado 9.262 B / 7 e legado+close 8.776 B / 5; qualidade 100, fechamento 120/120, paridade de digest.
- Piloto ao vivo JSON compacto vs legado: razão pareada de custo **0,757** (−24,3%).
- Caixa-preta vs JSON (A×B×C contemporâneo): razão pareada **0,775**; vs legado com guidance equalizada (sem esqueleto gratuito): **0,79**, fechamento 6/6 vs 4/6. Válido para o driver/modelo testados, não universal.
- Rodadas legadas/redesign (live_ab*, live_postseal, live_redesign*): sem ganho robusto do fluxo de dados/redesign prototipado; conclusões preservadas no histórico Git até `ca4cded`.
- Discovery holdout executável permanece em `benchmarks/discovery/holdout_aegis.mjs` (teste, não evidência congelada).

## Ferramentas (Frente 3 — Driver pareado + Ledger JSONL)

- `benchmarks/flow/ledger.mjs`: schema `aegis.flow_ledger.v1`, hashing canônico SHA-256 de tarefa e manifesto (`aegis.flow_tasks.v1`), agenda pareada determinística por seed (sem `Math.random()`), validação fail-closed, persistência JSONL append-only e agregação diagnóstica (`summarizeLedger` / `formatSummaryMarkdown`).
- `benchmarks/flow/runners.mjs`: adaptador OpenCode (`opencode run --format json --standalone --archived --auto`) com streaming NDJSON, reconciliação opcional somente-leitura via `opencode.db` (`node:sqlite`), contagem de `INPUT_FIELD_INVALID` / `[AEGIS][EVENT]`, hard-stop de parede e hard-stop de USD em tempo real (`USD_CAP_MIDRUN`), além do runner offline `mock`.
- `benchmarks/flow/driver.mjs`: orquestra execuções isoladas **Atual (`current`) × Sem Aegis (`no_aegis`)** sem variante de esquema, com ponte automatizada de selo humano (`executeVerifyContract`) no braço `current`, holdout comportamental cego (executado fora do workspace do agente) e detecção de `false_green`.
- `benchmarks/flow/flow_driver.test.mjs`: suíte offline (zero gasto live) cobrindo hashing, pareamento, validação do ledger, guardrails fail-closed, E2E com `aegis_cli.mjs` + selo + `close`, `false_green`, `INPUT_FIELD_INVALID`, `WALL_TIME_CAP`, `USD_CAP_MIDRUN` e `USD_CAP_PREFLIGHT`.

### Manifesto congelado de triagem (`diag_v1_screening.json`, `n = 6` pares)

- **Arquivo:** `benchmarks/flow/tasks/diag_v1_screening.json` (`schema: aegis.flow_tasks.v1`)
- **`manifest_hash` congelado:** `a83df890ae81919ac7aa0016de26f6bebc9a6ea35d784c28bc7aa2557e68c49d`
- **Holdouts cegos (fora do workspace do agente):** `benchmarks/flow/tasks/holdouts/*.holdout.test.mjs`
- **Verificação offline (`$0`):** `node --test benchmarks/flow/tasks/diag_v1_screening.test.mjs` prova `green-on-base` (testes do seed 6/6 PASS), `red-on-base` (holdouts cegos 6/6 FAIL na base), ausência de vazamento do holdout no seed e paridade de `task_hash` entre `--dry-run`, `current` e `no_aegis`.

| Tarefa | Domínio inédito | Ordem pareada (`seed=aegis-diag-v1`) | `task_hash` (SHA-256) |
|---|---|---|---|
| `diag-01-cron-window` | Agendamento em janela temporal / fuso / bissexto | `no_aegis->current` | `8a2115eb2e1e4463b43d54a0689d81977770d7ccbb2527c7b3e8670c1f056a48` |
| `diag-02-csv-dialect` | Lexer CSV RFC-4180 + dialeto + erros tipados | `current->no_aegis` | `b86e22b3b4b920ebe77f15749f7c0bee3929564464a9d96224ca6c9ab8179477` |
| `diag-03-rate-bucket` | Token bucket fracionário + `retryAfterMs` + relógio | `current->no_aegis` | `e05f049479e2149d5e16cc7c97c49c6c86fd2371d3079301c0f1789f323288da` |
| `diag-04-semver-resolver` | SemVer caret/prerelease + backtracking diamante | `no_aegis->current` | `a0104d47a0c5a66bff90e6a4cc64cc138d19af2e75dc4164ba8948624c58818a` |
| `diag-05-ini-merge` | Deep merge imutável + proveniência + redação | `current->no_aegis` | `3ea9de5bacd24edd102ccdc6dc5f7db3ae9fd8723b38cbd1fb4dc9dcc273c36f` |
| `diag-06-diff-patch` | Patch unificado multi-hunk + rollback atômico + CRLF | `no_aegis->current` | `b9619b9d40de6b17c50ff9a8b0fb40039b1101419072538905cc352a83534b68` |

### Uso e guardrails de gasto

```bash
# 1) Dry-run (padrão sem --live): valida manifesto, hashes e agenda pareada com $0
node benchmarks/flow/driver.mjs --manifest benchmarks/flow/tasks/diag_v1_screening.json --dry-run

# 2) Piloto curto (1 par) antes da triagem completa para validar cost/tokens no provedor
node benchmarks/flow/driver.mjs \
  --manifest benchmarks/flow/tasks/diag_v1_screening.json \
  --only diag-01-cron-window \
  --ledger benchmarks/flow/runs/pilot.jsonl \
  --live --approve-spend --max-usd <TETO_PILOTO> \
  --max-wall-ms 1200000 \
  --model <provider/model>

# 3) Triagem diagnóstica (n=6 pares, exige aprovação explícita + --max-usd > 0 + --model)
node benchmarks/flow/driver.mjs \
  --manifest benchmarks/flow/tasks/diag_v1_screening.json \
  --ledger benchmarks/flow/runs/diag_v1_screening.jsonl \
  --live --approve-spend --max-usd <TETO_USD> \
  --max-wall-ms 1200000 \
  --model <provider/model>

# 4) Resumo diagnóstico de um ledger existente
node benchmarks/flow/driver.mjs --summarize benchmarks/flow/runs/diag_v1_screening.jsonl
```

### Protocolo pré-registrado do diagnóstico inicial (`Atual × Sem Aegis`)

- **Objetivo:** localizar onde existe ao menos **15% de dólar (`minLeveragePct = 0.15`)** entre `current` e `no_aegis` (overhead total ou parcela `pre_seal_usd_share`) antes de testar qualquer variável de esquema isolada.
- **Controles:** tarefas externas inéditas congeladas por `task_hash`/`manifest_hash`, holdout comportamental cego, ordem pareada randomizada por `--seed`, teto de **20 min de parede por run** (`1_200_000 ms`) e hard-stop `--max-usd` aprovado pelo humano.
- **Honestidade amostral:** `n < 6` pares completos = `INSUFFICIENT_DATA`; `6 <= n < 12` = `SCREENING_ONLY` (triagem, nunca prova); confirmação exige `n >= 12` pares completos (`DIAGNOSTIC_LEVER_FOUND` vs `NO_15PCT_LEVER` vs `INCONCLUSIVE`).
- Ferramentas históricas anteriores permanecem recuperáveis no histórico Git até `ca4cded`.

## Hashes do conteúdo removido

| Arquivo | SHA-256 |
|---|---|
| `baseline_metrics.json` | `df9036fb551227b5eff784c2feebca98c148b84b4acf8179e7bd031df2a5baf3` |
| `baseline_tasks.json` | `b21df87d19273ea4211b9f40d6cfc6cad2f27a30df95b98a8c5749133ecef235` |
| `clean_eval_results.json` | `33947ca24f22529b4a4cf8b6b84db2e8b3eaa3f0fc8239c54b5b0f02067c0880` |
| `factorial_h123_metrics.json` | `952b5610e8bc05414679c64e0da347ab74e5f1e9899c9f96b5a548f6e889bc78` |
| `factorial_post_migration_metrics.json` | `3acd3506c99dcbb74d83e92a5650f5b2a3cb40eac64bba0def1bdecaa00fba89` |
| `live_ab2_metrics.json` | `1a2fbe79bf5ed06ccb234fa01c779900e030f4a657218550b8d3970c1d4366b5` |
| `live_ab2_tasks.json` | `f5d3e110322ceb7c755fc1d4a79a8a478d3adcb0c10b17374dc90fe02ccdd5c9` |
| `live_ab3_metrics.json` | `21a415d25d9503b154f4ce48bbfc711ce131fa8264650e4b7d38672b986363ce` |
| `live_ab3_tasks.json` | `838bed8d633d2dea5dc8619c05b192b15c9a5212642b1d9b26229b7dfa1c31d4` |
| `live_ab_metrics.json` | `5d19f36e6723a43d20b3943a67db67f1d227adb68de520bc3aaafed10c49638d` |
| `live_ab_tasks.json` | `12eaa77d153d94b87582b2e812a35f130d5d299be64835978ec4ae3ec3e611e2` |
| `live_postseal_metrics.json` | `74568791abb5321a9aa6e780f61b1d8766497cb80a8a61941c31238a75bdd31f` |
| `live_postseal_tasks.json` | `3a1c2f46acc869073f54512a28468f14848ab3b1b181fc10ec9e6231d60da987` |
| `live_redesign2_metrics.json` | `657ee58f6175f64055410bc6515b1139a62c170f03427e229d5e3610142dba23` |
| `live_redesign2_tasks.json` | `04b22f272c3e5c224013174cf0aff5719b39efa57b86aeeb6ef6a43db729504c` |
| `live_redesign3_metrics.json` | `666b26f2b8ead63fbc7f2a63818d74da2cea1e663a92cb76751a91f8e173927f` |
| `live_redesign3_tasks.json` | `537fd8ec2f3148db5736317c251fcacb42c6e9fc31603edb0df630ef2987fcbb` |
| `live_redesign_control_metrics.json` | `ab8cbd68037b970f263f37059ade891413b6fdb730b7860cbf003e278b3f2bd1` |
| `live_redesign_control_tasks.json` | `01cd78e2f24817a8f168d4bd831af5b62fcc470fc6dc036df93122134701bee9` |
| `live_redesign_metrics.json` | `4588bb36155825a41ead1cd128246436cd29392081404177b9931e96af8a59e9` |
| `live_redesign_tasks.json` | `c7f2b878486cbf99ed38a074e7cffa978321a37bf288547115e923fe361fd127` |
| `mechanical_ab.json` | `5d1fa39d50fe15b42068deb97a8282afff37f3868c20d166c6b346c4105b9567` |
| `phase2_metrics.json` | `9d909bb13ddc1326ce41fcfd4ed03790781468e274f69324e6c3542866ea15f2` |
| `phase2_tasks.json` | `24fe9465927b44bd5a3bf955707ab3a4634bf4f0eea2fd3df93c7a1e32ad4be0` |
