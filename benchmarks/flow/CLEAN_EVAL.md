# Clean Eval — Protocolo Isolado (Desenho-Alvo Puro × Legado Puro)

Este benchmark avalia o desenho-alvo original do Aegis **sem contaminação do legado**:

- Executa em diretórios efêmeros `/tmp/aegis-clean-eval-*` fora da árvore do repositório Aegis (nenhum `AGENTS.md`, hook ou plugin do Aegis pai vaza para a sessão).
- **Braço `legacy`:** legado puro em sessão única (`brief.md` → `contract.md` → `verify-contract --dry-run` → selo → impl → `check` + `git add` + `verify-staged`).
- **Braço `target-single`:** desenho-alvo puro em sessão única via [target_cli.mjs](./target_cli.mjs) (4 verbos `start`/`apply`/`seal`/`check`, 3 JSONs `context.json`/`contract.json`/`evidence.json`, zero `next`, zero `verify-contract --dry-run`, zero `verify-staged` separado).
- **Braço `target-handoff` (na tarefa longa `T3`):** mesmo desenho-alvo puro com `handoff.json` limpo pós-selo (apenas `demand`, `contract` e `evidence`, sem texto de pré-selo) em sessão nova.

## Tarefas calibradas

| ID | Fixture | Perfil | Arquivos | Holdout oculto |
|---|---|---|---:|---|
| `T1` | `config-merge` | Média clara | 14 | Deduplicação sem mutação, defaults parciais, `override` ausente |
| `T2` | `shipping-policy` | Média ambígua (com `Q-POLICY`) | 14 | Precedência cupom→piso frete grátis, fronteiras `INVALID_WEIGHT`/`INVALID_COUPON` |
| `T3` | `monorepo-billing` | Grande / exploração com distratores | 60 | Pipeline proration + cap 40% + imposto pós-desconto + entradas inválidas |

## Uso

```bash
# 1. Teste mecânico local (0 tokens): valida os 4 verbos, teto 8 KiB, Q-POLICY, handoff limpo e holdout
NODE_OPTIONS="--no-experimental-webstorage" node benchmarks/flow/clean_eval_harness.mjs --smoke

# 2. A/B ao vivo isolado via OpenCode (N repetições intercaladas)
NODE_OPTIONS="--no-experimental-webstorage" node benchmarks/flow/clean_eval_harness.mjs --run \
  --reps 3 \
  --tasks T1,T2,T3 \
  --arms legacy,target-single,target-handoff \
  --model opencode/deepseek-v4.1-flash#max \
  --out benchmarks/flow/clean_eval_results.json
```

## Critério Go / No-Go

- **GO:** `target-single` (ou `target-handoff` na `T3`) vence `legacy` em **custo mediano ≤ −15%** *ou* **passos/ferramentas ≤ −20%**, mantendo **taxa de aprovação ≥ no holdout oculto**, em pelo menos 2 das 3 tarefas (incluindo `T3`).
- **NO-GO:** ganho abaixo do limiar, empate dentro da variância ou regressão no holdout oculto.
- Métrica de tempo usa **`activeMs = modelMs + toolBusyMs`** (elimina o viés de pausa entre turnos do `observedWallMs`).
