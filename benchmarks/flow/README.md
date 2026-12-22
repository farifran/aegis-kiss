# Flow Metrics (D3)

> Nota de estado (2026-12-21): braços/modos legados removidos dos benchmarks executáveis. `clean_eval_harness.mjs`, `target_cli.mjs` e `CLEAN_EVAL.md` (protótipo desenho-alvo × legado puro, superado pelo fluxo de produção) foram deletados; `clean_eval_results.json` permanece como evidência histórica. Em `run_mechanical_ab.mjs` restam só o modo de dados/compacto (ver Uso); os JSONs históricos abaixo — incluindo os braços legados — não foram alterados e não são mais reproduzíveis pelos scripts atuais.
>
> Nota de estado (2026-12-20): as conclusões históricas abaixo que mantinham `next`/`apply` opt-in e o redesign congelado foram superadas pela decisão explícita de migrar para JSON compacto como padrão (ver `simple.md` §37). Os números e planos antigos permanecem como evidência/reprodução histórica; ganho de tokens ao vivo segue não provado.

Medição read-only do fluxo real via banco local do OpenCode (`~/.local/share/opencode/opencode.db`), usando `node:sqlite` (zero dependências novas).

## Uso

```bash
node benchmarks/flow/measure_session.mjs \
  --plan benchmarks/flow/baseline_tasks.json \
  --out benchmarks/flow/baseline_metrics.json
```

Opções: `--session <id>` sobrescreve a sessão do plano; `--db <path>` sobrescreve o banco; sem `--out` imprime JSON.

Benchmark mecânico (sem gasto de modelo; fixtures em diretórios temporários):

```bash
# overhead do modo de dados nas 6 fixtures (saída: modes.data por tarefa)
node benchmarks/flow/run_mechanical_ab.mjs [--out <metrics.json>]

# materializar fixture p/ sessão ao vivo / já selada / piloto redesenhado
node benchmarks/flow/run_mechanical_ab.mjs --materialize <taskId> <dir>
node benchmarks/flow/run_mechanical_ab.mjs --prepare-sealed <taskId> <dir>
node benchmarks/flow/run_mechanical_ab.mjs --prepare-pilot <taskId> <dir>
node benchmarks/flow/run_mechanical_ab.mjs --seal-pilot <taskId> <dir>

# fatorial H1-H3, só braços compactos (compact-close, compact-handoff)
node benchmarks/flow/run_mechanical_ab.mjs --factorial 10 --out <metrics.json>
```

Não há mais argumento de modo/braço legado: `--prepare-sealed`/`--prepare-pilot` não aceitam `<legacy|data>`/`<legacy|redesign>`, e o fatorial não roda `legacy`/`legacy-close`.

## Protocolo

- Janela de tarefa = do primeiro turno do usuário até o instante anterior ao próximo turno de usuário; turnos humanos de selo entram na janela e são contabilizados em `messages.userTurns`.
- Tokens e custo vêm dos campos do provedor por mensagem (`tokens.input/output/reasoning/cache`, `cost`). Tokens de artefato não são estimados por bytes; `briefBytes` é registrado em bytes.
- `toolCalls.failed` usa o exit/status estruturado da ferramenta; falhas de validação são contadas em `gateEvents` a partir das linhas `[AEGIS][EVENT] {...}` emitidas pelo próprio Aegis (`aegis.gate_event.v1`). O baseline histórico anterior à instrumentação tem `gateEvents.total = 0` (lacuna legada); novas coletas devem usar o schema estruturado.
- `observedWallMs` é relógio de parede entre primeira e última mensagem da janela; inclui espera humana e ociosidade, não é tempo ativo do modelo.
- Comparações futuras (Fase 2/poda) devem reutilizar as mesmas demandas fixas (ou tarefas equivalentes) com o mesmo modelo e registrar janela, SHA base e tamanho do brief.

## Baseline incluído

`baseline_tasks.json` fixa três demandas reais executadas em 19/12/2026 no worktree `aegis-contract-json` (sessão `ses_d73a8001cffdnaUqyqeB9S09cT`), com commits de referência e `briefBytes` observados. `baseline_metrics.json` é a saída congelada do script.

`phase2_tasks.json`/`phase2_metrics.json` registram a segunda coleta (instrumentação gateEvents, Fase 2 mínima e orientação brief/AGENTS), agora com contagem de `gateEvents`; as tarefas são diferentes do baseline e não formam A/B controlado.

`run_mechanical_ab.mjs` define 3 fixtures reproduzíveis (`tax-negative`, `slug-normalize`, `csv-escape`) e media o overhead mecânico legado vs `next`/`apply` (brief, artefatos, códigos/fixHint/field pointer, gateEvents, estado de `next`); hoje mede só o modo de dados. `mechanical_ab.json` é a saída congelada histórica (com o modo legado). Para A/B ao vivo (tokens/passos do modelo), materialize uma fixture com `node benchmarks/flow/run_mechanical_ab.mjs --materialize <taskId> <dir>` e colete as janelas de sessão com `measure_session.mjs`.

`live_ab_tasks.json`/`live_ab_metrics.json` registram o A/B ao vivo inicial nas 3 fixtures (6 subagentes frescos, 1 por tarefa/modo, parada no `dry-run PASS` antes do selo/implementação). O plano suporta `sessionId` por tarefa; o resultado mede passos/ferramentas/tokens/gateEvents por sessão, mas não é um A/B estatístico (1 repetição, variação de redação do modelo).

`live_ab2_tasks.json`/`live_ab2_metrics.json` registram a repetição após expor `decisionSchema` em `next --json`: os 3 caminhos de dados eliminaram as falhas `CONTRACT_INVALID` e ficaram próximos do legado (paridade, sem ganho claro em tarefas pequenas).

`run_mechanical_ab.mjs` também inclui as fixtures médias `invoice-total` (4 arquivos autorizados, 3 cenários, 13 arquivos no repo) e `config-merge` (3 autorizados, 3 cenários, 12 arquivos). `live_ab3_tasks.json`/`live_ab3_metrics.json` registram 3 repetições por célula (12 subagentes) nessas fixtures médias: o fluxo de dados não teve falhas de contrato, mas ficou ~30% mais passos e ~32% mais custo que o legado no pré-selo, sem evidência de ganho para justificar poda.

`run_mechanical_ab.mjs` inclui ainda a fixture maior `settlement-ledger` (6 arquivos autorizados, 4 cenários, 17 arquivos no repo) e o modo `--prepare-sealed <taskId> <dir>` (na época com argumento `<legacy|data>`, removido), que materializa a fixture com o contrato canônico já selado. Para medir a fase pós-selo sem interação humana, o harness chama `executeVerifyContract` com TTY/confirmação injetados apenas nessa fixture temporária; o selo real do repositório continua exigindo TTY humano. `live_postseal_tasks.json`/`live_postseal_metrics.json` registram a quarta rodada (18 subagentes: 3 tarefas × 2 modos × 3 repetições), parando em `[AEGIS][STAGED] PASS` após implementação + `check` + `verify-staged`. Resultado agregado pós-selo: legado 6,22 passos / 9,67 ferramentas / 11.321 input / US$ 0,00317 vs dados 7,00 / 12,11 / 12.624 / US$ 0,00324; na tarefa maior `settlement-ledger` os dados tiveram os mesmos passos, mas +36% ferramentas, +92% input e +59% custo; houve 1 `gateEvents` de validação no lado dados (retry de `check` em `config-merge`). Somando pré-selo + pós-selo nas tarefas médias, dados seguem ~24% mais passos e ~7% mais custo. Sem ganho medido do fluxo de dados, a decisão permanece: não podar e manter `next`/`apply` opt-in.

### Piloto do fluxo redesenhado (substituição, não camada aditiva)

Em 19/12/2026 foi medido um protótipo do fluxo redesenhado (`--prepare-pilot` / `--seal-pilot`, wrapper `pilot_check.mjs`) em 2 tarefas (`invoice-total` e `settlement-ledger`) × 3 repetições:

- **Legado:** mesma sessão faz pré-selo (contrato Markdown + `verify-contract --dry-run`), selo pelo harness, implementação + `check` + `git add` + `verify-staged`.
- **Redesign:** brief e template `decision.json` entregues pelo sistema; modelo só preenche Decision e roda `apply` (sem `next`/dry-run extra); selo; **handoff limpo em sessão nova**; implementação e um único `pilot_check check` (o wrapper faz `check` + stage dos autorizados + `verify-staged`).
- **Controle legado-limpo:** mesmo pré-selo legado, mas pós-selo em sessão nova com os comandos legados (`check`/`git add`/`verify-staged`), para separar handoff de remoção de responsabilidades.
- `live_redesign_tasks.json`/`live_redesign_metrics.json` (braços principal; legado em sessão única, redesign em pré/pós separadas) e `live_redesign_control_tasks.json`/`live_redesign_control_metrics.json` (controle legado-limpo) guardam as janelas e métricas. As fixtures usam `.harness/runtime` temporário em `/tmp/aegis-ab-redesign*`; o selo é simulado pelo harness apenas para medir o fluxo.
- **Resultado principal (média das 2 tarefas × 3 reps):** legado 12,00 passos / 18,17 ferramentas / 20.247 input / 162.731 cache read / US$ 0,005243 / 1,00 gateEvent vs redesign **11,83 / 19,00 / 16.311 / 118.656 / US$ 0,004221 / 1,33**. Custo mediano por célula: US$ 0,00507 → US$ 0,00398 (−21%). Em `invoice-total` o redesign teve −36% custo e −37% cache; em `settlement-ledger` custo praticamente empatado (−0,3%), mas cache −18% e wall ~−50%. O controle legado-limpo não reproduziu o ganho (custo US$ 0,00648; pior que legado), indicando que só limpar a sessão não basta — o ganho preliminar vem do conjunto sistema-conduzido (template/apply, handoff e wrapper de check).
- **Ressalvas:** N=3 por célula; alta variância; o brief do protótipo ainda continha o rodapé/esqueleto legado (causou 4 retries `CONTRACT_INVALID` de `apply` no pré-selo redesign — o modelo copiava “Risco: normal” para `decisions`); `aegis.invocations` não conta as chamadas internas do wrapper `pilot_check` no lado redesign; o controle legado-limpo herdou runtime de cópias e teve mais retries de `check`. Conclusão preliminar: a hipótese do redesign tem **sinal positivo** (~20% menos custo/contexto), mas precisa de uma segunda rodada com brief livre do legado e mais repetições antes de trocar garantias/fluxo padrão.

#### Segunda rodada do piloto redesenhado (brief sem resíduo legado, 3 tarefas)

`live_redesign2_tasks.json`/`live_redesign2_metrics.json` registram a segunda rodada: `invoice-total`, `config-merge` e `settlement-ledger` × 2 braços × 3 repetições. O brief do braço redesign foi reescrito para remover `Próximo passo`/esqueleto Markdown legados e incluir as regras do Decision; o template ganhou aviso explícito para não colocar `Risco:` em `decisions`. Resultado médio/tarefa (9 células por braço): legado 10,89 passos / 15,44 ferramentas / 15.099 input / 144.740 cache read / US$ 0,004271 / 0,67 gateEvent vs redesign **10,56 / 18,00 / 15.368 / 105.728 / US$ 0,003978 / 0,33**. Custo −6,9% (mediana −8,4%), cache −27%, raciocínio −28%, wall −42%, e zero retries de `apply` no pré-selo redesign; porém ferramentas +17%, input +2%, steps estáveis. Por tarefa: `config-merge` −32% custo, `invoice-total` −5%, mas `settlement-ledger` **+23% custo** (handoff limpo perdeu a evidência do brief e exigiu reler mais arquivos: input +47%, ferramentas +26%). A hipótese de contexto confirma-se parcialmente; o próximo ajuste natural é handoff “morno” com evidência seletiva (TaskRequest enxuto) antes de qualquer troca de fluxo/garantias.

`live_redesign3_tasks.json`/`live_redesign3_metrics.json` registram a terceira rodada (2 tarefas críticas `config-merge` e `settlement-ledger` × 2 braços × 3 repetições), com handoff “morno” no redesign: `--seal-pilot` gera `.harness/runtime/handoff.md` com demanda + contrato selado + evidência do brief (~4,9–5,3 KB em `config-merge`, ~6,7–7,1 KB em `settlement-ledger`), e a sessão pós-selo lê o handoff em vez de repetir a demanda no prompt. Resultado agregado: legado 10,83 passos / 14,67 ferramentas / 13.576 input / 150.592 cache / US$ 0,003906 / 0,67 gateEvent vs redesign **12,17 / 17,67 / 16.208 / 130.987 / US$ 0,004732 / 1,00** — redesign **+21% custo**, +12% passos, +20% ferramentas, +19% input, cache −13%, wall −43%. Por tarefa: `config-merge` +15% custo; `settlement-ledger` +26% custo (e retries extras de `check`). Combinando rodadas 2+3 nas duas tarefas críticas: legado US$ 0,004032 vs redesign US$ 0,004287 (**+6,3%**), sem ganho consistente. Conclusão do piloto: o redesign prototipado (template/apply + handoff + wrapper) não apresenta ganho robusto sobre o legado; o handoff morno piorou o custo ao inflar contexto/ferramentas e o ganho da rodada 2 não se replicou. Recomendação: **congelar o redesign** e não iniciar a Fase 3.

`run_mechanical_ab.mjs --factorial 10 --out benchmarks/flow/factorial_h123_metrics.json` rodava o A/B fatorial de protocolo H1–H3 (legado, legado+close, compacto+close, compacto+handoff; 3 tarefas × 10 repetições, erro injetado, sessão longa simulada no braço handoff); hoje roda só os braços compactos. Resultado e limites na seção 36 do `simple.md`.

`factorial_post_migration_metrics.json` registra a reexecução pós-migração para JSON padrão e pós-poda (`--factorial 10`, 120 execuções): legado 9.262 B/7 comandos, legado+`close` 8.776 B/5, compacto+`close` 7.203 B/4 e compacto+handoff 9.646 B/6, qualidade 100, fechamento 120/120 e paridade de digest. Contra a linha de base H1–H3, o braço compacto não mudou em bytes/comandos; os braços legados subiram 156 B pela orientação JSON padrão no brief, ampliando a vantagem relativa do compacto para −22,2% vs legado e −17,9% vs legado+`close`. Ganho de tokens ao vivo continua não provado.
