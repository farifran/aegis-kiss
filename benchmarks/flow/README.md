# Flow Metrics (D3)

Medição read-only do fluxo real via banco local do OpenCode (`~/.local/share/opencode/opencode.db`), usando `node:sqlite` (zero dependências novas).

## Uso

```bash
node benchmarks/flow/measure_session.mjs \
  --plan benchmarks/flow/baseline_tasks.json \
  --out benchmarks/flow/baseline_metrics.json
```

Opções: `--session <id>` sobrescreve a sessão do plano; `--db <path>` sobrescreve o banco; sem `--out` imprime JSON.

## Protocolo

- Janela de tarefa = do primeiro turno do usuário até o instante anterior ao próximo turno de usuário; turnos humanos de selo entram na janela e são contabilizados em `messages.userTurns`.
- Tokens e custo vêm dos campos do provedor por mensagem (`tokens.input/output/reasoning/cache`, `cost`). Tokens de artefato não são estimados por bytes; `briefBytes` é registrado em bytes.
- `toolCalls.failed` usa o exit/status estruturado da ferramenta; falhas de validação são contadas em `gateEvents` a partir das linhas `[AEGIS][EVENT] {...}` emitidas pelo próprio Aegis (`aegis.gate_event.v1`). O baseline histórico anterior à instrumentação tem `gateEvents.total = 0` (lacuna legada); novas coletas devem usar o schema estruturado.
- `observedWallMs` é relógio de parede entre primeira e última mensagem da janela; inclui espera humana e ociosidade, não é tempo ativo do modelo.
- Comparações futuras (Fase 2/poda) devem reutilizar as mesmas demandas fixas (ou tarefas equivalentes) com o mesmo modelo e registrar janela, SHA base e tamanho do brief.

## Baseline incluído

`baseline_tasks.json` fixa três demandas reais executadas em 19/12/2026 no worktree `aegis-contract-json` (sessão `ses_d73a8001cffdnaUqyqeB9S09cT`), com commits de referência e `briefBytes` observados. `baseline_metrics.json` é a saída congelada do script.

`phase2_tasks.json`/`phase2_metrics.json` registram a segunda coleta (instrumentação gateEvents, Fase 2 mínima e orientação brief/AGENTS), agora com contagem de `gateEvents`; as tarefas são diferentes do baseline e não formam A/B controlado.

`run_mechanical_ab.mjs` define 3 fixtures reproduzíveis (`tax-negative`, `slug-normalize`, `csv-escape`) e mede o overhead mecânico legado vs `next`/`apply` (brief, artefatos, códigos/fixHint/field pointer, gateEvents, estado de `next`). `mechanical_ab.json` é a saída congelada. Para A/B ao vivo (tokens/passos do modelo), materialize uma fixture com `node benchmarks/flow/run_mechanical_ab.mjs --materialize <taskId> <dir>` e colete as janelas de sessão com `measure_session.mjs`.

`live_ab_tasks.json`/`live_ab_metrics.json` registram o A/B ao vivo inicial nas 3 fixtures (6 subagentes frescos, 1 por tarefa/modo, parada no `dry-run PASS` antes do selo/implementação). O plano suporta `sessionId` por tarefa; o resultado mede passos/ferramentas/tokens/gateEvents por sessão, mas não é um A/B estatístico (1 repetição, variação de redação do modelo).

`live_ab2_tasks.json`/`live_ab2_metrics.json` registram a repetição após expor `decisionSchema` em `next --json`: os 3 caminhos de dados eliminaram as falhas `CONTRACT_INVALID` e ficaram próximos do legado (paridade, sem ganho claro em tarefas pequenas).

`run_mechanical_ab.mjs` também inclui as fixtures médias `invoice-total` (4 arquivos autorizados, 3 cenários, 13 arquivos no repo) e `config-merge` (3 autorizados, 3 cenários, 12 arquivos). `live_ab3_tasks.json`/`live_ab3_metrics.json` registram 3 repetições por célula (12 subagentes) nessas fixtures médias: o fluxo de dados não teve falhas de contrato, mas ficou ~30% mais passos e ~32% mais custo que o legado no pré-selo, sem evidência de ganho para justificar poda.

`run_mechanical_ab.mjs` inclui ainda a fixture maior `settlement-ledger` (6 arquivos autorizados, 4 cenários, 17 arquivos no repo) e o modo `--prepare-sealed <taskId> <dir> <legacy|data>`, que materializa a fixture com o contrato canônico já selado. Para medir a fase pós-selo sem interação humana, o harness chama `executeVerifyContract` com TTY/confirmação injetados apenas nessa fixture temporária; o selo real do repositório continua exigindo TTY humano. `live_postseal_tasks.json`/`live_postseal_metrics.json` registram a quarta rodada (18 subagentes: 3 tarefas × 2 modos × 3 repetições), parando em `[AEGIS][STAGED] PASS` após implementação + `check` + `verify-staged`. Resultado agregado pós-selo: legado 6,22 passos / 9,67 ferramentas / 11.321 input / US$ 0,00317 vs dados 7,00 / 12,11 / 12.624 / US$ 0,00324; na tarefa maior `settlement-ledger` os dados tiveram os mesmos passos, mas +36% ferramentas, +92% input e +59% custo; houve 1 `gateEvents` de validação no lado dados (retry de `check` em `config-merge`). Somando pré-selo + pós-selo nas tarefas médias, dados seguem ~24% mais passos e ~7% mais custo. Sem ganho medido do fluxo de dados, a decisão permanece: não podar e manter `next`/`apply` opt-in.
