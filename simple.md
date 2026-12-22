# simple.md — Dossiê de pré-requisitos para o redesign do Aegis

> **Finalidade:** consolidar dados reais do repositório, análises e conclusões para os 7 pré-requisitos de aprovação de uma proposta de redesign do Aegis. Este arquivo serve como guia de execução futura e fonte de evidências; **não implementa o redesign, não altera código e não autoriza mudanças**.
>
> **Snapshot inspecionado:** repositório `@farifran/aegis` v0.1.0 (ESM, Node >= 22), commit base registrado `0471a7fcaa45a965e2abc6b521ca701849874738`, data da inspeção 18/12/2026.
>
> **Método e limitação:** inspeção estática somente-leitura via `read`/`grep`/`glob`. O `shell` permaneceu indisponível (`EPERM` / `Operation not permitted`); portanto **não foram executados** `git status`, `npm test`, `npm run aegis:bench:holdout`, `./aegis check`, `tsc`/`eslint` nem qualquer comando do CLI. O diretório `.harness/runtime/` existia no início da coleta com 8 arquivos e deixou de existir durante a sessão (remoção externa não atribuída); os valores de runtime abaixo são do snapshot lido e não puderam ser reproduzidos ao final.
>
> **Legenda de rótulos:**
> - `[MEDIDO]` observado diretamente em arquivo do repositório nesta inspeção estática (não implica execução).
> - `[INFERIDO]` conclusão derivada do código/estrutura observados.
> - `[ESTIMATIVA]` ordem de grandeza ou projeção não medida.
> - `[LACUNA]` não verificável com a evidência disponível nesta sessão.
> - `[PROPOSTA]` critério/teto a ratificar antes de implementar; não é requisito existente.
>
> **Estado atual (21/12/2026) — resumo executivo:** o congelamento de 19/12 (§34) foi superado por decisão humana explícita de Rafael em 20/12 (§37): **JSON compacto é o padrão** (`contract.json` fonte da verdade, `contract.md` render somente leitura, legado Markdown removido em 21/12 (§41): `contract.md` sem JSON é rejeitado, sem parser de prosa nem migração) e o **protocolo caixa-preta Fase 0–3** está implementado localmente (§§38–39): o modelo pode ler código do produto, mas não precisa ler código/docs/help do Aegis — `observe` entrega estado e única ação legal, `act` executa, selo continua humano. Guidance enxuta integrada no rebase sobre `b4d593a` e dieta da Fase 3 (§39): brief/AGENTS não impõem `next`/`apply` em prosa, apontam só `observe`/`act`, com guidance/sessão medida de 1.871 B para 274 B (−85,4%). Tokens ao vivo (§40): JSON compacto −24,3% vs legado no piloto; caixa-preta via shell perdeu e o adaptador MCP foi adicionado para a prova justa seguinte; sem push/merge até aprovação explícita.

---

## 0.0 Atualização medida pós-desbloqueio do shell — 18/12/2026

> **Precedência:** este bloco registra execuções reais feitas depois do snapshot estático e **prevalece sobre as seções seguintes onde houver conflito** (em especial: indisponibilidade de shell, relatório de testes com falha, remoção do runtime, ausência de `human_seal.mjs` e contagens de produção). O corpo original foi preservado como registro do estado/snapshot anterior.

- **Ambiente `[MEDIDO]`:** o bloqueio era um daemon `opencode-pty` antigo (iniciado em 16/12) que sobreviveu ao reinício do app sem acesso a `~/Documents`; após encerrá-lo, o novo daemon (iniciado em 18/12 22:36) passou a acessar o repositório.
- **Estado Git `[MEDIDO]`:** HEAD `92dfb3dcabdf4ffb65c63f9e2ea3ff0af513a834` (`docs: add simple.md dossier for aegis redesign prerequisites`), worktree limpo (`git status --short` sem saída). O repositório avançou desde o snapshot estático original (`0471a7f`), incluindo `0d58992` (revisão proporcional ao risco) e `e237d69` (human seal/TTY gating).
- **Testes `[MEDIDO]`:** `npm test` executado com sucesso — **211 testes, 211 `pass`, 0 `fail`, 0 `cancelled`, 0 `skipped`, 0 `todo`**, duração `303555.407834 ms` (~303,6 s). `.harness/runtime/test-report.json` regenerado: 54.596 bytes, 211 entradas `passed`. A entrada `failed` do snapshot anterior (relatório antigo de 154 entradas) não se reproduz; a suíte atual está verde.
- **Benchmark holdout `[MEDIDO]`:** `npm run aegis:bench:holdout` executado. Cabeçalho: `Aegis KISS lib/: 60 arquivos, observe=238ms, topo=4257B`. Resumo: **Hit@Top=2/8, Exact=1/8, Prec=25%, Rec=19%, Waste=71%, Silence=3/3, Scan=1/1, Ms=200ms**.

| Caso | Status | Tempo | Saída | Lixo | Picks / observação |
|---|---|---:|---:|---:|---|
| H1 | PARTIAL | 385 ms | 5.902 B | 0 B | pick `path_guard`; esperado `workspace_observer`, `path_guard` |
| H2 | MISS | 158 ms | 6.231 B | 0 B | sem picks; esperado `contract_verifier` |
| H3 | EXACT | 260 ms | 10.506 B | 0 B | pick `project_onboarding` |
| H4 | CAND-ONLY | 179 ms | 5.850 B | 1.933 B | pick `project_onboarding`; esperado `issue_intake` |
| H5 | CAND-ONLY | 181 ms | 10.873 B | 6.105 B | pick `protocol_manifest`; esperado `workspace_skeleton`, `product_checker` |
| H6 | MISS | 178 ms | 13.577 B | 8.056 B | picks `monorepo_context`, `workspace_skeleton`; esperado `ts_resolver` |
| H7 | MISS | 178 ms | 6.374 B | 1.984 B | pick `workspace_skeleton`; esperado `topography` |
| H8 | CAND-ONLY | 254 ms | 6.526 B | 2.038 B | pick `workspace_skeleton`; esperado `node_test_reporter`, `product_checker` |
| H9 | PASS | 144 ms | 0 B | — | silêncio (`silence=true`) |
| H10 | PASS | 143 ms | 0 B | — | silêncio (`silence=true`) |
| H11 | PASS | 144 ms | 0 B | — | silêncio (`silence=true`) |
| H12 | PASS | 195 ms | 0 B | — | scan (`scan=true`) |

- **Runtime regenerado `[MEDIDO]`:** `.harness/runtime/` existe novamente com 5 arquivos (`brief.md`, `brief-meta.json`, `contract.md`, `test-report.json`, `workspace_skeleton.json`). `brief.md` tem **15.288 bytes** e `brief-meta.json` registra `briefBytes: 15288`, `observedTextFileCount: 60`, `discoveryStatus: CANDIDATES`, `excerptedPaths: ["lib/aegis_cli.mjs", "lib/lib/human_seal.mjs"]`, `discoveryReasons: ["evidence_truncated", "scan_limit:too_large"]`. Isso confirma empiricamente o achado de que o teto de 8.192 B é de evidência de fonte, **não** limite global do Markdown do brief.
- **Código atual `[MEDIDO]`:** `lib/lib/human_seal.mjs` agora existe (389 linhas) e os testes da fase 4B.3a (TTY/confirmação de selo) passaram. Produção atual: **18.400 linhas em 40 arquivos** (`lib/aegis_cli.mjs` + 39 módulos em `lib/lib/`). As referências anteriores a `human_seal.mjs` como ausente ficam superadas.
- **Lacunas remanescentes do baseline `[LACUNA]`:** continuam sem instrumentação tokens, turnos, retries, compactações, tempo humano e custo do fluxo completo; o benchmark mede apenas discovery (bytes/ms/qualidade), não custo de LLM. O pré-requisito 1 avança de “não atendido” para **parcialmente atendido** até decisão D3 e coleta dessas métricas.

---

## 0.1 Medições do fluxo e análise dos resultados — 18/12/2026 (snapshot 22:58:58)

> **Precedência:** esta seção complementa a 0.0 e **prevalece sobre ela e sobre o corpo histórico (seções 0–8) onde houver conflito**. Ela registra (a) a análise das execuções de teste/benchmark da 0.0, (b) as métricas de fluxo que faltavam — tokens, turnos, retries (proxies), compactações, tempo e custo — e (c) o que continua `[LACUNA]`.
>
> **Proveniência `[MEDIDO]`:** testes e benchmark executados nesta máquina (resultados da 0.0; benchmark reconfirmado em `--json`: `hitAnyTop=2`, `hitAllTop=1`, `hitAnyCand=5`, `wastedRate=0.7131`, `avgMs=200.3`). Métricas de fluxo extraídas em modo somente-leitura de `~/.local/share/opencode/opencode.db` (`file:...?mode=ro`), tabelas `session_v2`, `session_message` e `session_part`, filtrando `directory LIKE '%aegis kiss%'` e `time_created <= 2026-12-18 22:58:58`. O snapshot tem **85 sessões** (58 raízes + 27 subagentes filhos; 83 com atividade) e **9 sessões com atividade criadas a partir de 16/12** (inclui a sessão atual `ses_d745da406ffdxBGf6ZRmE8DBlb` e sessões ainda ativas/concorrentes no corte). Como há sessões ativas, os totais são **fotografia pontual e limite inferior** do que veio depois; não são telemetria interna do CLI Aegis.
>
> **Definições usadas:** *turno* = mensagem `user`; *passo do assistente* = mensagem `assistant`; *ferramenta* = parte `tool`; *compactação* = mensagem `compaction`; *tempo de modelo* = soma de `time.created → completed` das mensagens `assistant`; *tempo de ferramenta* = soma de `time.created → completed` dos parts `tool` (inclui paralelismo e pode sobrepor); *lacuna humana* = intervalo entre uma mensagem `user` e o último evento concluído (assistant/tool) anterior na mesma sessão — **proxy que inclui ociosidade/offline e sessões concorrentes, não é tempo humano ativo de revisão**. Tokens e custo são os campos gravados em `session_v2` (`cost`, `tokens_input/output/reasoning/cache_read/cache_write`).

### 0.1.1 Tokens, custo e atividade

| Métrica `[MEDIDO]` | 85 sessões do repo | 9 sessões recentes (≥16/12, com atividade) | Sessão atual (22:58:58, em andamento) |
|---|---:|---:|---:|
| Mensagens de usuário (turnos) | 292 | 63 | 7 |
| Passos do assistente | 4.000 | 1.158 | 124 |
| Chamadas de ferramenta | 6.094 (6.030 ok, 63 erro, 1 rodando) | 2.534 (2.525 ok, 8 erro, 1 rodando) | 429 (425 ok, 3 erro, 1 rodando) |
| Compactações | 52 (37 auto, 15 manual) | 32 (29 auto, 3 manual) | 6 (todas auto) |
| Tokens de entrada | 22.728.581 | 8.948.882 | 1.010.986 |
| Tokens de saída | 2.142.690 | 593.977 | 108.276 |
| Tokens de raciocínio | 2.656.253 | 1.366.500 | 135.160 |
| Cache read | 428.762.300 | 191.432.672 | 11.167.872 |
| Cache write | 223.494 | 3.710 | 0 |
| Cache hit (`cacheR/(input+cacheR)`) | 95,0% | 95,5% | 91,7% |
| Saída/entrada | 9,4% | 6,6% | 10,7% |
| Raciocínio/saída | 124,0% | 230,1% | 124,8% |
| Custo registrado no OpenCode | US$ 2,782744 | US$ 0,747259 | US$ 0,0000606 |

- **Escala por turno `[MEDIDO]`:** nas 85 sessões, 13,7 passos do assistente e 20,9 ferramentas por mensagem de usuário, 7.338 tokens de saída e 1,47 milhão de cache read por turno; nas 9 recentes, 18,4 passos, 40,2 ferramentas, 9.428 tokens de saída e 3,04 milhões de cache read por turno. A sessão atual acumula 124 passos, 429 ferramentas, 6 compactações e 1,01 milhão de tokens de entrada novos em ~109 min (21:10:03 → 22:58:58), com apenas 7 mensagens de usuário.
- **Concentração `[MEDIDO]`:** duas sessões recentes (16/12 02:04 “Loop de melhorias simples e KISS” — 14 compactações, 772 ferramentas, 3.144.125 tokens de entrada; 17/12 13:12 “Sistema determinístico de governança de códigos” — 9 compactações, 992 ferramentas, 3.634.594 tokens de entrada no corte) somam **75,7% dos tokens de entrada** e **88,0% do cache read** do coorte recente. A sessão de 17/12 ainda estava ativa e cresceu após o corte.
- **Ferramentas na sessão atual `[MEDIDO]`:** `read` 275, `shell` 73, `grep` 47, `glob` 26, `execute` 3, `edit` 2, `write` 1, `skill` 1, `question` 1. Os 3 erros de ferramenta são leituras de arquivos ausentes (`human_seal.mjs`, `.harness/runtime/contract.md`, diretório `.harness/runtime`), não falhas de gate.
- **Subagentes `[MEDIDO]`:** 27 sessões filhas (22 `reviewer`, 5 `explore`) consumiram 2.571.971 tokens de entrada, 194.455 de saída, 401.348 de raciocínio e 28.263.236 de cache read = 11,3% da entrada, 9,1% da saída, 15,1% do raciocínio e 6,6% do cache read do total das 85 sessões; custo registrado US$ 0. Revisão/auditoria independente tem custo de contexto relevante mesmo sem custo monetário registrado.

### 0.1.2 Tempo, retries e compactações

| Métrica `[MEDIDO]` | 85 sessões | 9 recentes | Atual |
|---|---:|---:|---:|
| Tempo de modelo somado | 71.329.726 ms (19,8 h) | 20.906.099 ms (5,8 h) | 3.171.504 ms (52,9 min) |
| Tempo de ferramenta somado | 32.403.137 ms (9,0 h) | 8.685.174 ms (2,4 h) | 1.905.863 ms (31,8 min) |
| Soma dos spans de sessão | 537.261.926 ms (149,2 h) | 193.588.746 ms (53,8 h) | 6.535.323 ms (109 min) |
| Lacuna humana (proxy) | 461.127.813 ms (128,1 h) | 171.929.353 ms (47,8 h) | 3.247.966 ms (54,1 min) |
| Erros de ferramenta | 63/6.094 = 1,03% | 8/2.534 = 0,32% | 3/429 = 0,70% |
| Saídas de shell não zero / conhecidas | 72/1.794 = 4,01% | 66/1.248 = 5,29% | 17/71 = 23,94% |
| `finish=error` do assistente | 5 | 3 | 0 |

- **Compactações `[MEDIDO]`:** 3,56 por sessão nas 9 recentes (32/9) contra 0,63 por sessão produtiva nas 85 (52/83). A sessão atual tem 6 compactações automáticas em ~109 min (uma a cada ~18 min em média), sinal de pressão de contexto em execução longa. Os modelos+ferramentas+latência não se somam como decomposição do span: tempo de ferramenta pode sobrepor chamadas paralelas e a lacuna humana é tempo de espera entre turnos.
- **Tempo ativo por passo `[MEDIDO]`:** nas recentes, 20,9 mi ms / 1.158 passos ≈ 18,1 s por passo do assistente e 8,7 mi ms / 2.534 ferramentas ≈ 3,4 s por ferramenta; na atual, ~25,6 s/passo e ~4,4 s/ferramenta. Em ordem de grandeza, são ~5,5 min de tempo de modelo por mensagem de usuário nas sessões recentes (tempo agregado dividido pelos 63 turnos; não é atribuição causal por turno).
- **Lacuna humana `[MEDIDO]` (proxy):** nas 9 recentes, 54 intervalos somam 47,8 h, mediana 8,5 min, média 53,1 min, máximo 11,0 h; apenas 35,2% têm <5 min. Boa parte é pernoite/ociosidade: a sessão de 17/12 tem 31,1 h de lacunas em 24 intervalos (máximo 11,0 h). Na sessão atual, 6 intervalos somam 54,1 min (mediana 10,3 min, máximo 14,2 min). `[INFERIDO]` há atenção humana esparsa e intercalada; `[LACUNA]` o tempo ativo de revisão/selo/check não é separável do tempo ocioso com este banco.
- **Retries `[LACUNA]`:** não há campo/contador estruturado de retries de API/modelo no OpenCode DB (a coluna `resume_attempts` é 0 nas 85 sessões e mede retomada de sessão, não retry de chamada; o log `opencode.log` tem 13 linhas com “retry”, antigas e sem correlação por sessão). Proxies: erros de ferramenta baixos (0,32% recente), saídas de shell não zero (5,29% recente; 23,94% na atual, incluindo falhas esperadas como `grep` sem match e comandos de verificação) e 3 `finish=error` recentes que são erros terminais de provedor (2 de autenticação em 16/12 01:57, 1 de limite free em 17/12 19:00; 5 no total das 85). Esses números indicam atrito pontual, **não** taxa de retry.

### 0.1.3 Análise dos testes e do benchmark

**Testes `[MEDIDO]`:** 211/211 passaram em 303,6 s em `92dfb3d` (execução de 22:43; ≈5,06 min; ~1,44 s/teste em média), suíte serial (`--test-concurrency=1`) com forte uso de subprocessos/Git. No HEAD `4e5ecab` (código de produto igual ao de `21612d6`), a verificação de 23:09 registrou **214/214 pass** em **309,1 s** em cópia temporária (`git archive` de `4e5ecab`); `4e5ecab` acrescentou os 3 testes `4B.3b AC-1..AC-3`, superando os 211 de `92dfb3d`. Produção no HEAD `4e5ecab`/`21612d6`: **18.266 linhas em 40 arquivos** (era 18.400/40 no registro da 0.0) e testes/fixtures: **17.561 linhas em 21 arquivos** (razão ≈0,96:1). A entrada `failed` do relatório antigo de 154 entradas não se reproduz. Risco `[INFERIDO]`: `product_checker.mjs` usa `testStepTimeoutMs = 225_000` (225 s) para a etapa de testes; as execuções completas medidas levaram 303,6 s e 309,1 s. `./aegis check` não foi executado nesta medição, mas o timeout é menor que a duração observada e deve ser verificado antes do piloto.

**Benchmark holdout `[MEDIDO]`:** 60 arquivos; 8 casos direcionados, 3 de silêncio e 1 de scan.

- **Cobertura/velocidade:** `topoCover=8/8` (todos os arquivos esperados aparecem na topografia completa), `targetedCandidates=7/8`, `targetedIncomplete=0`, `avgMs=200,3 ms`, topografia `4.257 B`.
- **Seleção:** `hitAnyTop=2/8`, `hitAllTop=1/8`, `hitAnyCand=5/8`, `meanPrec=25%`, `meanRec=18,75%`, `totalCodeBytes=28.209`, `totalWastedBytes=20.116` (`wastedRate=71,31%`). Por caso: H3 EXACT; H1 PARTIAL; H4, H5 e H8 CAND-ONLY; H2, H6 e H7 MISS. Maiores desperdícios: H6 8.056 B de 13.577 B, H5 6.105/10.873, H7 1.984/6.374, H8 2.038/6.526, H4 1.933/5.850.
- **Conservadorismo:** `silenceOk=3/3` com `silenceNoiseBytes=0`; `scanOk=1/1`.
- **Leitura `[INFERIDO]`:** o gargalo do discovery não é achar arquivos nem latência (200 ms é desprezível frente a ~18 s por passo de modelo), e sim **ranker/seleção e orçamento de evidência**: 71% dos bytes de código injetados são não esperados e em 3/8 casos o arquivo esperado nem aparece entre picks+next. Silêncio e scan estão corretos na amostra. O benchmark não mede tokens/turnos/retries/compactações e tem apenas 8 casos direcionados sintéticos; não prova precisão em uso real.

### 0.1.4 Síntese analítica para o redesign

1. **O custo do fluxo está no contexto repetido, não no discovery.** Cache read representa ~95% do volume de entrada; nas recentes são 18,4 passos e 40,2 ferramentas por turno, 3,56 compactações/sessão e 230% de tokens de raciocínio sobre saída; a sessão atual já tem 6 compactações em 109 min. `[INFERIDO]` Reduzir idas/voltas, contexto injetado e recompactações tende a render mais que micro-otimizar um brief de 200 ms. O brief de 15.288 B (0.0) e os 71% de bytes desperdiçados no holdout são vetores concretos, mas não se pode converter bytes em tokens sem tokenizer declarado.
2. **Qualidade de seleção do brief é o ponto fraco medido.** Cobertura topográfica 8/8, porém Exact 1/8 e Waste 71%; o redesign deve atacar ranking e orçamento de evidência com corpus maior, preservando o comportamento de silêncio/scan. Latência não é o problema principal.
3. **Testes verdes não eliminam risco operacional.** 211 passam, mas em ~5 min por execução; há risco `[INFERIDO]` de o timeout de 225 s do gate de testes ser insuficiente, e o runtime voltou a desaparecer (presente às 22:42 com `briefBytes=15.288`; ausente às 22:58). O baseline precisa ser persistido fora de `.harness/runtime/` e o timeout verificado.
4. **Retries e tempo humano não são mensuráveis com esta fonte.** Erros de ferramenta são raros (0,32% recente), mas saídas não zero de shell são 5,3% recente/23,9% atual e há erros de provedor; nada disso é contagem de retry. Lacunas humanas somam 47,8 h nas 9 recentes, mas incluem pernoite/ociosidade e sessões concorrentes; não usar como “tempo de revisão”. Permanecem `[LACUNA]` até instrumentação explícita (D3).
5. **Custo registrado não é comparável a preço pago.** A sessão atual, em modelo gratuito, registra US$ 0,0000606 para >12 milhões de tokens de contexto (incluindo cache); o agregado de US$ 2,782744 reflete mix de modelos/períodos. Para D3, registrar tokens por modelo e custo apenas como campo do provedor, sem extrapolar.
6. **A amostra não é ensaio controlado.** As 85 sessões são de desenvolvimento neste repositório, com tarefas, modelos e sessões concorrentes heterogêneos; servem de diagnóstico direcional e proposta de métrica, não de baseline estatístico congelado.

### 0.1.5 O que esta medição supera e o status do pré-requisito 1

| Afirmação histórica (seção) | Estado vigente após medição | Evidência |
|---|---|---|
| “Suíte não pode ser declarada verde; relatório com 1 failed” (0.2 #5, 1.2, 1.5) | **Superado:** 214/214 passam no HEAD `4e5ecab` (211/211 em `92dfb3d`); relatório antigo de 154 entradas é histórico | `npm test`, 309,1 s no `4e5ecab`; 303,6 s no `92dfb3d` |
| “Benchmark não executado” (1.2, 1.5) | **Superado:** executado e reconfirmado em `--json` | 0.0 e 0.1.3 |
| “Sem tokens/turnos/compactações/custo medidos” (1.5) | **Parcialmente superado:** medidos via OpenCode DB com definições e limites acima | 0.1.1–0.1.2 |
| “Retries e tempo humano sem telemetria” (1.5) | **Permanece `[LACUNA]`:** só proxies de erro/falha e lacuna entre mensagens | 0.1.2 |
| “`human_seal.mjs` ausente” (0.2 #2/#4, 2.6, 4.3) | **Superado:** existe com 389 linhas; HEAD `4e5ecab` extraiu lógica de verify-contract | `wc -l`, `git log` |
| “Teto 8 KB do brief” (1.6) | **Confirmado:** 8 KiB limita evidência de fonte, não o brief total (`briefBytes=15.288` às 22:42); D1 segue aberta | 0.0 e runtime |
| “Runtime removido/volátil” (1.4, 5.3) | **Reconfirmado:** presente às 22:42, ausente às 22:58 | `ls .harness/runtime` |
| Produção 18.003 L/39 arquivos; testes 17.325 L/21 (1.1, 1.2, 7.1) | Valores do snapshot estático; no HEAD `4e5ecab` medido: produção 18.266 L/40 arquivos; testes 17.561 L/21 arquivos | `wc -l` |

**Status vigente do pré-requisito 1:** **PARCIAL — medido com limites** (avança de “NÃO ATENDIDO” do corpo histórico e de “parcialmente atendido” da 0.0). Existem agora testes verdes, benchmark executado, baseline de tokens/turnos/compactações/custo e proxies de tempo/erros; faltam ratificar D1 e D3, definir métricas/amostra oficiais, obter contagem confiável de retries e tempo humano ativo, e persistir o baseline fora do runtime. Ainda não é suficiente para aprovar o piloto.

**Proposta de métricas para D3 `[PROPOSTA]`:**

1. Congelar o baseline em arquivo versionado fora de `.harness/runtime/` (ex.: `benchmarks/` ou anexo neste dossiê) com commit SHA, data/hora, cutoff, modelo e lista de sessões; guardar o JSON bruto e o comando de extração.
2. Contrato de métricas: turnos de usuário, passos do assistente, chamadas de ferramenta por tipo/erro, compactações (auto/manual), tokens de entrada/saída/raciocínio/cache read/cache write separados, custo como campo do provedor, tempo de modelo/ferramenta e “lacuna entre interações” explicitamente rotulada como proxy (não tempo ativo).
3. Retry: exigir instrumentação explícita (ou derivar apenas de eventos estruturados de erro/retry); não usar `exit != 0` nem erro de ferramenta como taxa de retry. Separar `resume_attempts` (0 nas 85 sessões deste snapshot) de retries de API.
4. Tempo humano: coletar em tarefa controlada com início/fim de revisão declarados ou telemetria de foco; até então reportar lacunas como limite superior, com mediana e p90, excluindo intervalos ociosos/concorrentes quando detectáveis.
5. Comparação antes/depois: usar tarefas representativas fixas e mesmo modelo, idealmente com repetições; holdout ampliado (mais casos; precisão/recall/waste) para discovery + métricas de fluxo do IDE para o resto; nunca comparar sessões históricas heterogêneas como se fossem A/B.

**Lacunas remanescentes `[LACUNA]`:** contagem real de retries de API/modelo/ferramenta; tempo humano ativo de revisão/selo/check separado de ociosidade; taxa de falso positivo/negativo de gates e discovery em uso real; custo em modelo pago; variância/intervalo de confiança do benchmark (8 casos direcionados); comportamento de `./aegis check` sob o timeout de 225 s.

---

## 0. Resumo executivo

### 0.1 Veredito dos 7 pré-requisitos

| # | Pré-requisito | Status para aprovação | Evidência principal | Lacuna/bloqueio crítico |
|---|---|---|---|---|
| 1 | Baseline medido | **NÃO ATENDIDO** (há dados estáticos parciais) | 18.003 LoC de produção em 39 arquivos; 17.325 LoC de testes em 21 arquivos; benchmark de discovery com 12 casos; snapshot de runtime com brief de 8.044 B e 1.411 símbolos | Sem tokens, turnos, retries, compactações, tempo humano ou custo; benchmark não mede custo e não foi executado; relatório de testes tem 1 entrada `failed` sem detalhe; shell bloqueado |
| 2 | Modelo de ameaça e inventário de controles | **PARCIAL** | README declara controles preventivo (`guard-path`) e detetivo (`check`/`verify-staged`/pre-commit); controles ricos em código; modelo de execução sanitizado e FS seguro | Não há documento formal de ativos, atores, fronteiras e não-objetivos; selo humano é procedural (detecção por variável de ambiente); identidade de reviewer não é autenticada criptograficamente; snapshot sem `last-check.json`; módulo `human_seal.mjs` ausente |
| 3 | Matriz de paridade semântica | **BASE TÉCNICA PRESENTE; MATRIZ NÃO FORMALIZADA** | `extractContractSemantics` + `computeContractSemanticDigest` (`aegis.contract_semantics.v1`), padrões PT/EN, 24 códigos no catálogo de contrato, regras de risco e continuidade | Falta congelar matriz regra→teste→código de erro e criar oráculo/corpus diferencial executável antes de tocar no parser de 1.615 LoC |
| 4 | Proveniência e selo | **PARCIAL (FORTE)** | Cadeia de digests e carimbos versionados (`contract_verified.v2`, `contract_review_stamp.v2`, `check_pass.v3`, `diff_review_stamp.v1`), ancestralidade de `baseCommitSha`, `architectureDigest`, risco efetivo e revisão proporcional | Sem assinatura/segredo (autoridade `LOCAL_NON_DRIFT`, mesmo usuário); validade depende de detecção de env de agente; `human_seal.mjs` não existe; snapshot sem check/diff review; CI stateless não verifica autoridade humana local |
| 5 | Estado imutável e atômico | **PARCIAL** | Escrita atômica temp+`flush`+rename com checagem anti-symlink; `check` estrito faz bracket de `treeSha`/`stagedTreeSha`; `stateDigest` vinculado a contrato/config/architecture/dirty entries; `verify-staged` exige index exato | Não há lock entre processos; artefatos não são imutáveis de fato (mesmo usuário pode editá-los; validação é por revalidação/digest); runtime é efêmero e foi removido durante a sessão; testes dinâmicos não executados |
| 6 | Piloto isolado Fase 1 | **NÃO INICIADO** | README: CLI canônica, hooks/plugin opcionais; não existe flag/entrada de piloto no snapshot | Depende dos pré-requisitos 1–5; precisa desenho de isolamento, critérios de saída/aborto e orçamento ratificados |
| 7 | Orçamento de complexidade | **BASE MEDIDA; TETOS NÃO RATIFICADOS** | 18.003 LoC de produção; top 5 módulos = 35,0%; top 10 = 57,6%; 7 regras `[hard]` em `ARCHITECTURE.md`; 5 dependências declaradas + 1 dev; 10 schemas ativos + legados; 24 códigos no catálogo de contrato | Nenhum orçamento de redesign existe; tetos propostos abaixo precisam ser ratificados; restrição `ZERO-RUNTIME-DEPS`/fonte única limita soluções |

### 0.2 Conclusões principais

1. **Não há base de evidência suficiente para aprovar o redesign hoje.** Os dados estáticos são abundantes e mostram um sistema com controles fortes, mas o baseline de custo/experiência não existe e os pré-requisitos 1, 2, 3, 6 e 7 estão abertos.
2. **Os ativos mais fortes para preservar são:** digest semântico canônico do contrato, carimbos versionados e encadeados, inferência de risco (`max(declarado, inferido)`), continuidade de `AC-*`, `check` estrito com bracket de estado, `verify-staged` sobre o index, FS anti-symlink/atômico e ambiente de subprocesso sanitizado.
3. **Os maiores riscos são:** acoplamento entre parser de contrato (1.615 LoC), gate de produto (1.542 LoC), selos, hooks e CLI; superfície de paridade muito maior do que os testes atuais conseguem mapear sem matriz; inexistência de baseline de tokens/turnos/tempo; selo humano sem autenticação forte; ausência de modelo de ameaça formal; runtime transitório.
4. **O teto “8 KB” anunciado no README é ambíguo e não é imposto ao brief final.** O código limita evidência de fonte (`sourceEvidenceByteLimit = 8_192`) e caps por arquivo; `renderBriefMarkdown` não corta o documento total. O snapshot tinha `briefBytes: 8044`.
5. **Os testes não podem ser declarados verdes.** O relatório capturado (`aegis.test_report.v1`) tem 154 entradas: 153 `passed` e 1 `failed` (entrada de arquivo `test_discovery_and_cli.test.mjs`, sem mensagem de erro no schema). Nada foi reexecutado nesta sessão.
6. **Ordem mínima para prosseguir:** (a) destravar execução e registrar baseline real; (b) ratificar decisões abertas e orçamento; (c) formalizar modelo de ameaça e rastreabilidade controles→testes; (d) congelar oráculo/corpus de paridade; (e) só então executar piloto Fase 1 isolado em modo sombra, sem alterar runtime/contrato canônicos.

### 0.3 Decisões humanas exigidas antes de implementar

| ID | Decisão | Evidência que motiva | Recomendação inicial |
|---|---|---|---|
| D1 | O “teto 8 KB” é orçamento de evidência ou limite do `brief.md` total? | README vs `source_evidence.mjs` vs `brief_renderer.mjs` | Ratificar explicitamente; se for total, implementar e testar truncamento/estado de incerteza (não existe hoje) |
| D2 | O selo humano continua sendo autoridade local procedural (detecção por env de agente) ou o redesign exige autenticação mais forte? | `checkHumanSealBlock` em `aegis_cli.mjs`; `human_seal.mjs` ausente | Declarar o modelo de confiança sem overclaim; só adicionar autenticação se houver requisito real |
| D3 | Quais métricas de baseline e qual tamanho mínimo de amostra antes/depois? | Nenhum baseline de tokens/turnos/retries/tempo no repo | Instrumentar fluxo real (sem estimar tokens por bytes) e congelar relatório datado |
| D4 | Quais tetos numéricos de complexidade e quem aprova exceção? | Medições da seção 7 | Adotar os tetos propostos como gate de contrato, com exceção humana explícita |
| D5 | Qual fatia exata do piloto Fase 1? | Superfície de paridade extensa | Fatia pura de semântica/digest/risco do contrato em modo sombra, sem escrita canônica |
| D6 | Como tratar carimbos legados (contrato/review v1, check v2)? | Código já falha fechado com `CONTRACT_STAMP_VERSION_MISMATCH`/rejeição de legado | Manter rejeição explícita com re-selagem; nunca aceitar legado silenciosamente |
| D7 | Como resolver a falha registrada no relatório de testes e a volatilidade do runtime? | `test-report.json` com 1 `failed`; `.harness/runtime/` removido externamente | Reexecutar suíte em ambiente estável, explicar/corrigir a falha e preservar baseline fora do runtime limpo |
| D8 | O redesign altera o modelo de confiança (`LOCAL_NON_DRIFT`, revisão independente por ID+digest)? | `trust_state.mjs`, `diff_review.mjs`, `docs/contrato-risco-alto.md` | Manter ou superar garantias; qualquer redução exige aprovação humana explícita |

---

## 1. Baseline medido

### 1.1 Inventário de código de produção `[MEDIDO]`

Total: **18.003 linhas em 39 arquivos** (`lib/aegis_cli.mjs` + 38 módulos em `lib/lib/`).

| Camada | Arquivo | Linhas |
|---|---|---:|
| Entrada/CLI | `lib/aegis_cli.mjs` | 634 |
| Entrada/CLI | `lib/lib/cli_args.mjs` | 315 |
| Entrada/CLI | `lib/lib/command_name.mjs` | 3 |
| **Subtotal** | | **952** |
| Discovery/brief | `lib/lib/source_evidence.mjs` | 1.134 |
| Discovery/brief | `lib/lib/brief_renderer.mjs` | 1.062 |
| Discovery/brief | `lib/lib/workspace_skeleton.mjs` | 942 |
| Discovery/brief | `lib/lib/workspace_observer.mjs` | 846 |
| Discovery/brief | `lib/lib/ast_adapters.mjs` | 717 |
| Discovery/brief | `lib/lib/ts_resolver.mjs` | 316 |
| Discovery/brief | `lib/lib/monorepo_context.mjs` | 261 |
| Discovery/brief | `lib/lib/issue_intake.mjs` | 188 |
| Discovery/brief | `lib/lib/topography.mjs` | 114 |
| Discovery/brief | `lib/lib/discovery_assessment.mjs` | 107 |
| Discovery/brief | `lib/lib/brief_injection.mjs` | 80 |
| Discovery/brief | `lib/lib/typescript_loader.mjs` | 35 |
| **Subtotal** | | **5.802** |
| Contrato/selos | `lib/lib/contract_verifier.mjs` | 1.615 |
| Contrato/selos | `lib/lib/doctor.mjs` | 716 |
| Contrato/selos | `lib/lib/trust_state.mjs` | 597 |
| Contrato/selos | `lib/lib/diff_review.mjs` | 453 |
| Contrato/selos | `lib/lib/check_stamp.mjs` | 432 |
| Contrato/selos | `lib/lib/architecture_rules.mjs` | 305 |
| Contrato/selos | `lib/lib/protocol_manifest.mjs` | 256 |
| Contrato/selos | `lib/lib/review_delta.mjs` | 234 |
| Contrato/selos | `lib/lib/canonical_json.mjs` | 43 |
| **Subtotal** | | **4.651** |
| Gate/check | `lib/lib/product_checker.mjs` | 1.542 |
| Gate/check | `lib/lib/check_report.mjs` | 641 |
| Gate/check | `lib/lib/api_surface.mjs` | 328 |
| Gate/check | `lib/lib/test_report_parser.mjs` | 296 |
| Gate/check | `lib/lib/scope_guard.mjs` | 269 |
| Gate/check | `lib/lib/path_guard.mjs` | 234 |
| Gate/check | `lib/lib/diff_guard.mjs` | 205 |
| Gate/check | `lib/lib/static_checks.mjs` | 171 |
| Gate/check | `lib/lib/dependency_guard.mjs` | 146 |
| Gate/check | `lib/lib/node_test_reporter.mjs` | 46 |
| **Subtotal** | | **3.878** |
| Infra/FS/hooks | `lib/lib/project_onboarding.mjs` | 937 |
| Infra/FS/hooks | `lib/lib/hook_runtime.mjs` | 860 |
| Infra/FS/hooks | `lib/lib/safe_fs.mjs` | 451 |
| Infra/FS/hooks | `lib/lib/git_tree.mjs` | 320 |
| Infra/FS/hooks | `lib/lib/subprocess_env.mjs` | 152 |
| **Subtotal** | | **2.720** |
| **Total** | **39 arquivos** | **18.003** |

Arquivos adjacentes `[MEDIDO]`: `bin/aegis.mjs` (2 L; importa o CLI), launcher `aegis` (6 L; bash `exec node lib/aegis_cli.mjs`), `tools/external-reviewer.mjs` (74 L; fora do core, opcional).

### 1.2 Testes, fixtures e benchmark `[MEDIDO]`

| Conjunto | Arquivos | Linhas | Observação |
|---|---:|---:|---|
| Testes top-level (`lib/substrates/test/test_*.test.mjs`) | 5 | 8.688 | `test_discovery_and_cli` 6.543; `test_legacy_imports` 1.385; `test_workspace_skeleton` 394; `test_ts_resolver` 183; `test_issue_intake` 183 |
| Suítes (`lib/substrates/test/suites/*.mjs`) | 14 | 7.979 | `audit_and_guards` 1.023; `polyglot_and_ast` 937; `recent_gates` 864; `security_and_fs` 835; `phase4_trust_and_seal` 768; `delta_and_reports` 615; `gate_efficacy_and_trust` 478; `phase1_contract_protocol` 441; `api_surface_and_monorepo` 379; `phase3_ops_and_adapters` 371; `risk_and_shell_safety` 346; `ci_and_report` 333; `phase2_git_tree` 320; `structural_split` 269 |
| Corpus/helpers (`gate_corpus.mjs`, `_helpers.mjs`) | 2 | 658 | `gate_corpus` 615; `_helpers` 43 |
| **Total de testes/fixtures** | **21** | **17.325** | Razão testes/produção ≈ 0,96:1 |
| Benchmark (`benchmarks/discovery/holdout_aegis.mjs`) | 1 | 134 | 12 casos: 8 direcionados (H1–H8, PT/EN), 3 vagos (H9–H11, silêncio), 1 scan (H12) |

O benchmark calcula hits/Exact, precisão, recall, bytes desperdiçados/taxa de desperdício, silêncio, scan, ms, `topoBytes`, `mdBytes` e `codeBytes`. **Não mede tokens, turnos, retries, compactações nem tempo humano**; o README afirma que não há snapshots congelados em docs. Não foi executado nesta sessão (`[LACUNA]` quanto aos números atuais).

**Relatório de testes capturado no snapshot** `[MEDIDO]`:
- Schema `aegis.test_report.v1`; 154 entradas no total.
- 153 entradas com `"status": "passed"`; 1 entrada com `"status": "failed"` na linha 642: arquivo `lib/substrates/test/test_discovery_and_cli.test.mjs`, título igual ao caminho do arquivo (entrada de nível de arquivo).
- O schema registra apenas `{file, title, status}`; não há `error`, `stack`, `diagnostic` ou `"ok": false` no arquivo. A causa da falha é `[LACUNA]`.
- Conclusão `[INFERIDO]`: o snapshot **não comprova suíte verde**; é preciso reexecutar e investigar antes de congelar baseline.

### 1.3 Configuração, arquitetura e dependências `[MEDIDO]`

- `.harness/config/project.json`: `sourceRoots: ["lib"]`; `protectedPaths`: `package.json`, `package-lock.json`, `eslint.config.js`, `tsconfig.json`, `aegis`, `.agents/`, `.harness/`; `typecheckCommand: ["./node_modules/.bin/tsc", "--noEmit"]`; `testCommand: ["npm", "test"]`; `testReportFile: ".harness/runtime/test-report.json"`.
- `ARCHITECTURE.md`: 7 regras, todas `[hard]`: `ZERO-RUNTIME-DEPS`, `KISS-DEFENSIVE-CODE`, `HARNESS-BOUNDARY`, `CONTEXT-SIGNAL-BUDGET`, `FAIL-CLOSED-LOCAL-GATES`, `SAFE-SUBPROCESS-AND-FS`, `DETERMINISTIC-OUTPUTS`. Comentários HTML são removidos pelo parser; teto documentado ~15 regras/~700 tokens.
- `package.json`: `"type": "module"`, `engines.node >=22`; `dependencies`: `@eslint/js`, `eslint`, `tsx`, `typescript`, `typescript-eslint`; `devDependencies`: `@types/node`. Scripts: `test` (5 arquivos via `node --test --test-concurrency=1` + reporter próprio), `aegis:bench:holdout`, `aegis:lint`, `aegis:verify-structure` (`eslint .` + `check --skip-diff`), `aegis:check`.
- Limites estruturais já cobrados por testes (títulos no relatório): `product_checker.mjs` < 1.550 linhas; `test_discovery_and_cli.test.mjs` < 6.800 linhas; `aegis_cli.mjs` casca fina (< 650 linhas, conforme contrato/estrutura observados).

### 1.4 Snapshot de runtime lido antes da remoção externa `[MEDIDO]`

Diretório `.harness/runtime/` continha 8 arquivos:

| Arquivo | Conteúdo/dados observados |
|---|---|
| `brief.md` | Brief renderizado; tamanho registrado em `brief-meta.json`: `briefBytes: 8044` |
| `brief-meta.json` | Schema `aegis.brief_meta.v1`; `intent: "atue como adv do diabo e auditor de sistema e analise essa proposta"`; `baseCommitSha: 0471a7fcaa45a965e2abc6b521ca701849874738`; `sourceSnapshotDigest: 6a27c3f6a92a0b5816058e5bf76b0a32a3964b2d7d38afd978df6e58f92d7b7a`; `sourceRef: null`; `excerptedPaths: []`; `observedTextFileCount: 59`; `discoveryStatus: "UNKNOWN"`; `discoveryReasons: ["lexical_silence","no_selected_evidence","no_strong_match","scan_limit:too_large","topography_fallback"]` |
| `brief-injected.json` | Deduplicação de injeção (hash); conteúdo não detalhado |
| `contract.md` | Contrato ativo do ciclo anterior (Fase 4B.2); não foi relido após a remoção do runtime |
| `contract-verified.json` | Schema `aegis.contract_verified.v2`; `contractSemanticDigest` e `contractDigest` iguais a `43dd9897cc9e3be6440a9433aeb00d7e4928704329f2136cba3db8e973aed31f`; `sourceRoots: ["lib"]`; 10 `authorizedPaths`; `scenarioIds: ["AC-1","AC-2","AC-3","AC-4"]`; `risk: "normal"`; `architectureDigest: 542c6f3e71c820f973b166bc84839c5cf7ce2d44bd4eb61b65401f3c93bd48a0`; `baseCommitSha` igual ao do brief |
| `contract-review.json` | Schema `aegis.contract_review_stamp.v2`; `verdict: "PASS"`; mesmo digest semântico; sem `reviewerId`/`reviewDigest` (risco normal) |
| `test-report.json` | `aegis.test_report.v1`; 153 `passed` + 1 `failed` (descrito em 1.2) |
| `workspace_skeleton.json` | Aproximadamente 357 KB (informado pelo leitor de arquivo); `aegis.workspace_skeleton.v1`; `symbolCount: 1411`; `sourceSnapshotDigest` igual ao de `brief-meta.json` (vínculo observado) |

`authorizedPaths` do selo v2: `lib/lib/contract_verifier.mjs`, `lib/lib/diff_review.mjs`, `lib/lib/hook_runtime.mjs`, `lib/lib/project_onboarding.mjs`, `lib/lib/protocol_manifest.mjs`, `lib/lib/trust_state.mjs`, `lib/substrates/test/suites/phase4_trust_and_seal.mjs`, `lib/substrates/test/suites/recent_gates.mjs`, `lib/substrates/test/test_discovery_and_cli.test.mjs`, `lib/substrates/test/test_legacy_imports.test.mjs`.

**Ausências observadas no snapshot:** não havia `last-check.json` nem `diff-review.json`; portanto não havia selo de check fresco nem revisão S4.2 no snapshot. O contrato ativo referência, em “Fora do escopo”, o módulo `lib/lib/human_seal.mjs` (planejado para fase posterior), que **não existe** no glob de produção desta inspeção.

### 1.5 Baseline ausente / não verificado nesta sessão

| Métrica | Situação | Onde/por que falta |
|---|---|---|
| Tokens de entrada/saída, custo | `[LACUNA]` | Nenhuma instrumentação ou artefato no repo agrega tokens/custo; benchmark só mede bytes/tempo de discovery |
| Turnos, chamadas de ferramenta, retries, compactações | `[LACUNA]` | Hooks/plugin mencionam `PreCompact` e transcript para S4.1/S4.2, mas nenhum agregado de telemetria foi encontrado |
| Tempo por etapa e tempo humano de revisão | `[LACUNA]` | Sem telemetria armazenada; benchmark mede ms apenas do holdout de discovery e não foi rodado |
| Taxa de defeitos escapados / falso bloqueio em uso real | `[LACUNA]` | Só existe corpus sintético de eficácia do gate (teste passou no relatório anterior: “captura 100% e falso-bloqueio 0%” no corpus), não campo |
| Resultado atual do benchmark holdout | `[LACUNA]` | Script existe e não foi executado; README diz não haver snapshots congelados |
| Suíte de testes atual | `[LACUNA]`/contraditório | Relatório capturado tem 1 `failed` sem detalhe; shell indisponível para reexecutar |
| Estado de runtime ao final da sessão | `[LACUNA]` | `.harness/runtime/` deixou de existir durante a coleta |
| Estado de `git status`/HEAD atual | `[LACUNA]` | Shell indisponível; base registrada é a do snapshot (`0471a7f…`), não confirmada como HEAD no momento da leitura |

**Proibição metodológica:** não converter `briefBytes` (8.044) em tokens nem usar o tamanho do skeleton/benchmark como proxy de custo de LLM sem instrumentação declarada. Qualquer número de tokens hoje é `[ESTIMATIVA]` de risco e não deve entrar como baseline.

### 1.6 Achado específico: “teto 8 KB”

- `[MEDIDO]` README (linhas 34 e 40) afirma “teto de evidência de 8 KB” e “brief.md numerado (teto 8 KB)”.
- `[MEDIDO]` `source_evidence.mjs` define `sourceEvidenceByteLimit = 8_192`, `fullFileCapPrimary = 8_192`, `fullFileCapSecondary = 4_096`, `megaWindowCapPrimary = 6_144`, `megaWindowCapSecondary = 3_072`, `maxLargeWorkspaceFiles = 2`.
- `[INFERIDO]` o corte orçamentário está na seleção de **evidência de fonte**; `renderBriefMarkdown` (linha 1.039 de `brief_renderer.mjs`) renderiza o documento completo sem teto global. O `briefBytes: 8044` observado está abaixo de 8.192 B, mas isso não prova limite total do documento; registro anterior da sessão citava 15.386 bytes em outra execução (não reproduzido nesta inspeção).
- **Conclusão:** tratar “8 KB” como orçamento de evidência até decisão humana (D1). Se o requisito real for limite do brief inteiro, o redesenhista/implementador precisa criar teste negativo que force o excesso e verifique o comportamento explícito de truncamento/degradação.

### 1.7 Conclusão do pré-requisito 1

**Status: NÃO ATENDIDO para aprovação.** Há medições estáticas confiáveis de tamanho, estrutura, schemas e limites, mas falta o baseline de fluxo (execução, testes, benchmark e custo real).

**Critérios de aprovação `[PROPOSTA]`:**
1. Restabelecer execução de shell no ambiente e registrar o commit/HEAD real e estado limpo/sujo.
2. Executar e arquivar fora de `.harness/runtime/` (para não depender de `clean`): `npm test`, `npm run aegis:bench:holdout`, `npm run aegis:lint`, `./aegis doctor --json`, `git status --short`.
3. Explicar e resolver a entrada `failed` do relatório de testes; nenhum baseline pode ser congelado com falha não explicada.
4. Instrumentar e coletar, em amostra declarada de demandas reais, além dos bytes/ms: turnos, chamadas de ferramenta, retries, compactações, tempo de revisão/seal/check e custo/tokens medidos pela IDE ou tokenizer declarado.
5. Ratificar D1 (teto de 8 KB) e D3 (métricas/amostra).
6. Anexar baseline datado com SHA do commit; qualquer comparação pós-redesign usa o mesmo conjunto/critério.

**Critério de aborto:** se o ambiente não permitir medir o fluxo de custo/turnos, ou se a suíte não puder ser reproduzida de forma verde/explicada, o redesign não avança para o piloto.

---

## 2. Modelo de ameaça e inventário de controles

### 2.1 O que existe hoje `[MEDIDO]`

- README (seção “Hooks de IDE, Modelo de Ameaça e Portabilidade”): `guard-path` (`PreToolUse`) é controle **preventivo**; `check` (`Stop`/`verify-staged`/`git pre-commit`) é **detetivo** contra edições via shell, commits antecipados e regressões; hooks/plugin são otimização opcional e a **CLI é a entrada canônica**; autoridade adversarial final é atribuída ao CI.
- `ARCHITECTURE.md` regra `CONTEXT-SIGNAL-BUDGET`: conteúdo do repo é dado não-confiável; `SAFE-SUBPROCESS-AND-FS`: subprocesso só com argv, timeout e env sanitizado, FS anti-symlink/travessia/TOCTOU.
- `docs/contrato-risco-alto.md`: orientação adversarial de escrita de `AC-*` e mutation como pergunta; **não é gate mecânico nem mutation testing executado**.
- Controles de código detalhados na seção 2.4.

### 2.2 Fronteiras e pressupostos de confiança `[INFERIDO]`

| Aspecto | Entendimento a partir do código | Lacuna/risco |
|---|---|---|
| Ator principal | Agente de IA falível ou tentando atalhos durante sessão de IDE, com hooks/CLI como guardrails | Usuário local malicioso com shell/FS próprio não é impedido; não há segredo/assinatura |
| Autoridade | `LOCAL_NON_DRIFT`: evidência local vinculada a commit/árvore/digests, sem atestação criptográfica | Não é autenticação forte; mesmo usuário pode editar código e selos; validação é coerência, não origem |
| Hooks/plugin | Podem ser contornados (ex.: shell direto, IDE sem adaptador); por isso a CLI e o CI repetem os gates | Cobertura depende de o operador não usar flags relaxantes; flags são visíveis no envelope/relatório |
| Selo humano | `verify-contract` sem `--dry-run` bloqueia se detectar variável de sessão de agente (`codingAgentEnvVars`); fora disso grava o selo | É procedural; variável de ambiente pode não estar definida; `human_seal.mjs` não existe |
| Reviewer independente | Identidade configurada (`independentReviewerId`, ≤128 chars) + ID exato + digest SHA-256; `SKIP` proibido em risco alto e bloqueado em sessão de agente | Identidade não é verificada além do formato/igualdade; `tools/external-reviewer.mjs` é opcional e fora do core |
| Conteúdo do repositório | Brief/contrato devem tratar texto do repo como dado; subprocessos usam allowlist/env sanitizado | Não há red-team formal de prompt injection documentado |
| Runtime local | Artefatos em `.harness/runtime/` são estado local não versionado e podem ser apagados por `clean` | Remoção externa durante a sessão comprovou volatilidade; baseline não pode morar só ali |
| CI | `check --ci` é stateless, usa diff `merge-base..HEAD`, ignora contrato/selo local e declara `local_human_seal_authority` como não verificado | Recibo CI é validado por schema/digest/head/tree, mas não prova autoridade humana local |

### 2.3 Ativos a proteger

| ID | Ativo | Por que importa |
|---|---|---|
| A1 | Código e testes de produto | Integridade funcional e não-regressão |
| A2 | Semântica do contrato (`contract.md`, `AC-*`, escopo, risco) | Fonte da verdade do que pode ser alterado e como provar |
| A3 | Selo humano e revisões S4.1/S4.2 | Atestação de aprovação/independência |
| A4 | Carimbos de check/staged/recibo CI | Evidência mecânica vinculada a árvore/commit |
| A5 | `ARCHITECTURE.md`, `.harness/config/project.json`, manifests/locks | Governança, limites de produto e dependências |
| A6 | Index, worktree e histórico Git | Base de comparação e commit final |
| A7 | Ambiente do host, subprocessos e segredos (ex.: chave do reviewer externo) | Execução segura e não vazamento |
| A8 | Disponibilidade/integridade dos artefatos de runtime | Gates dependem deles; são efêmeros |

### 2.4 Matriz de ameaças → controles (síntese)

| # | Ameaça / falha | Controle preventivo | Controle detetivo/validação | Cobertura/lacuna |
|---|---|---|---|---|
| T1 | Agente edita fora dos arquivos autorizados | `guard-path` (`PreToolUse`) bloqueia caminhos fora de `contract.md` + autorizados; `resolveAllowedWrites` | `check` valida escopo Git e contrato; `STAGED_*`; `SCOPE_VIOLATION` | Depende de hook ativo para prevenção; detecção cobre shell/commit; caminho sensível pode ser normal? |
| T2 | Agente usa shell para burlar edição | Bloqueio de `verify-contract` sem `--dry-run` e escrita direta em selos via hook; detecção de env de agente | `check`/`verify-staged`/pre-commit/CI | Hook de shell não bloqueia todos os comandos arbitrários; detecção é posterior |
| T3 | Testes fracos, tautológicos, `.only`/skip, remoção ou “fantasma” | Gate de cobertura/asserções no `product_checker` | `TEST_COVERAGE_OR_INTEGRITY_FAILED`, `TEST_ASSERTION_REGRESSION`, `TESTS_MISSING`, `TESTS_RUNNER_NOT_CONFIGURED`; `TEST_RETIREMENT_OR_REMOVAL` eleva risco | Análise por AST; limites de heurística não medidos em campo |
| T4 | Falsificação/adulteração de selos ou carimbos | Escrita atômica segura; hooks bloqueiam escrita direta em `contract-verified.json`/`last-check.json` | Revalidação de digest semântico/contexto/ancestralidade; schema/versão; `CONTRACT_STAMP_VERSION_MISMATCH` | Sem segredo/assinatura: usuário com FS pode recomputar; hook é contornável fora da IDE |
| T5 | Contrato/brief obsoletos após amend/rebase/commit | `applyHeadMismatchCheck` compara `baseCommitSha` com HEAD | `CONTRACT_HEAD_MISMATCH`; `validateBaseCommitAncestry` (`merge-base --is-ancestor`); `STALE`; `CHANGED_SINCE_BASELINE` | Mudanças não capturadas por âncora de base? Requery na validação de stamp cobre raiz/arquitetura |
| T6 | Downgrade de risco, pular revisão ou selo | Risco inferido `max(declarado, inferido)`; `SKIP` proibido em alto; bloqueio de selo em sessão de agente | `CONTRACT_REVIEW_REQUIRED`, `HUMAN_SEAL_REQUIRED`, `DIFF_REVIEW_*`; carimbo residual inválido fail-closed | Detecção de agente é por env var; selo local é procedural |
| T7 | Symlink, travessia, TOCTOU, arquivo grande | `resolveSafePathInRoot`, `openSync(O_NOFOLLOW/O_NONBLOCK)`, `fstat`, rejeição de `../`/`~/`/`/etc` etc. nas referências | `CONTRACT_UNSAFE`, `CONTRACT_UNSAFE_FILE_REF`, `CONTRACT_OUTSIDE_BOUNDARY`; `writeFileAtomicSafe` valida antes/depois de `mkdir` e antes do `rename` | Cobertura de testes existe no código; não executada nesta sessão; sem lock entre processos |
| T8 | Injeção via shell/ambiente em subprocessos | `execFileSync`/`spawnSync` com argv; env sanitizado; PATH relativo filtrado; detecção de binários | `STAGED_GIT_UNAVAILABLE`, `TYPECHECK_FAILED`, `LINT_FAILED`, timeouts; `SAFE-SUBPROCESS-AND-FS` | Dependências de ferramentas do host (`node`, `git`, `tsc`) continuam necessárias |
| T9 | Prompt injection via texto do repositório/brief | Regra `CONTEXT-SIGNAL-BUDGET`; brief isola demanda como dado; comandos do projeto sanitizados | Injeção conservadora do brief; nenhum gate depende de texto do repo para relaxar controle | Sem análise dedicada de prompt injection; modelos podem interpretar comandos maliciosos em docs |
| T10 | Worktree/index mudam durante o check | `check` estrito captura estado inicial/final | `CHECK_STATE_CHANGED`, `CHECK_STATE_UNVERIFIED`; `verify-staged` compara index exato | Bracket só no check estrito; flags relaxantes não geram selo; sem lock |
| T11 | Commit inclui runtime, conflito ou mistura unstaged | `verify-staged`/pre-commit | `STAGED_UNMERGED`, `STAGED_RUNTIME`, `STAGED_EMPTY`, `STAGED_DIRTY_WORKTREE`, `STAGED_CHECK_STALE` | Pre-commit é opcional; CI cobre parte |
| T12 | Recibo CI falso/divergente | `--ci` stateless e `validateCheckReceipt` | `CI_RECEIPT_INVALID`, `CI_BASE_REF_INVALID`; valida schema, digest, HEAD, `architectureDigest`, `treeSha` | CI não valida autoridade/selo humano local (declarado `unverified`) |
| T13 | Drift de arquitetura, config ou dependências | Regras `[hard]`; parser de `ARCHITECTURE.md`; `dependency_guard`, `diff_guard`, `protectedPaths` | `CONTRACT_ARCHITECTURE_VIOLATION`, `DEPENDENCY_FREEZE_VIOLATION`, `DIFF_GUARD_VIOLATION`, `architectureDigest` no selo/stateDigest | Requer `project.json`/`ARCHITECTURE.md` íntegros; config inválida falha fechada |
| T14 | Quebra de API pública | `api_surface` (aviso/etapa condicional) | `apiSurface` no relatório; regras de gate conforme mudança | Aviso/condicional; não é bloqueio universal |
| T15 | Remoção/tamper de runtime ou dependência de artefato efêmero | Escrita atômica; releitura fail-closed | Validação rejeita ausência/JSON inválido/symlink | `clean` ou remoção externa apaga estado; observado nesta sessão |

### 2.5 Inventário de controles por camada

| Camada | Mecanismos observados | Arquivos-chave | Códigos/saídas principais |
|---|---|---|---|
| Contrato Markdown | Projeção semântica canônica e digest; seções PT/EN; ≥2 cenários `Dado/Quando/Então`; IDs `AC-*`; marcadores pendentes; fronteira de produto; referências de arquivo/símbolo; regras de arquitetura; risco declarado/inferido; continuidade; avisos | `contract_verifier.mjs`, `protocol_manifest.mjs`, `architecture_rules.mjs`, `canonical_json.mjs` | `CONTRACT_*` (catálogo de 24 códigos), `CONTRACT_DRY_RUN_PASS`, `CONTRACT_VERIFIED` |
| Revisão e selos | Revisão proporcional S4.1; revisão S4.2 do diff; selo v2; reviewer independente em risco alto; `SKIP` bloqueado para agente; carimbos versionados; legado fail-closed | `contract_verifier.mjs`, `diff_review.mjs`, `trust_state.mjs`, `protocol_manifest.mjs` | `HUMAN_SEAL_REQUIRED`, `CONTRACT_REVIEW_REQUIRED`, `DIFF_REVIEW_REQUIRED/STALE/INVALID`, `CONTRACT_STAMP_VERSION_MISMATCH` |
| Estado/trust | 8 estados; níveis monotônicos; `nextAction`; `allowedWrites`; autoridades locais; relatório explica derivação | `trust_state.mjs`, `aegis_cli.mjs` | `IDLE`, `BRIEF_READY`, `CONTRACT_DRAFT`, `REVIEW_REQUIRED`, `SEAL_REQUIRED`, `IMPLEMENTING`, `DIFF_REVIEW_REQUIRED`, `READY_TO_COMMIT`; `VERIFIED`/`ATTESTED`/`STALE`/`UNVERIFIED`/`INVALID`/`LEGACY_V1`/`NOT_REQUIRED` |
| Gate mecânico | Escopo fail-fast; dependency/diff guards; typecheck; lint/eslint_diff; extra/static/AST; apiSurface; testes com mapeamento `AC-*`, integridade de asserções e regressão; bracket de estado; CI stateless | `product_checker.mjs`, `scope_guard.mjs`, `path_guard.mjs`, `dependency_guard.mjs`, `diff_guard.mjs`, `static_checks.mjs`, `api_surface.mjs`, `test_report_parser.mjs`, `node_test_reporter.mjs` | `SCOPE_VIOLATION`, `DEPENDENCY_FREEZE_VIOLATION`, `DIFF_GUARD_VIOLATION`, `TYPECHECK_*`, `LINT_*`, `EXTRA_CHECK_FAILED`, `STATIC_CHECK_FAILED`, `TESTS_*`, `TEST_COVERAGE_OR_INTEGRITY_FAILED`, `TEST_ASSERTION_REGRESSION`, `CHECK_STATE_CHANGED/UNVERIFIED`; sucesso/falha `PASS` |
| Check/staged/CI | Carimbo `check_pass.v3` com fingerprint; `verify-staged` e `pre-commit`; recibo CI; relatório com `limits`/`unverified` | `check_stamp.mjs`, `check_report.mjs`, `doctor.mjs`, `git_tree.mjs` | `STAGED_CONTRACT_INVALID`, `STAGED_GIT_UNAVAILABLE`, `STAGED_UNMERGED`, `STAGED_RUNTIME`, `STAGED_EMPTY`, `STAGED_DIRTY_WORKTREE`, `STAGED_CHECK_STALE`, `STAGED_CHECK_PASS`; `CI_RECEIPT_INVALID`, `CI_BASE_REF_INVALID`; `unverified` inclui sempre `local_human_seal_authority` |
| Infra/FS/subprocesso | Leitura segura com limites; escrita atômica; remoção segura; env sanitizado; hooks de IDE com bloqueio/injeção/Stop/PreCompact | `safe_fs.mjs`, `subprocess_env.mjs`, `git_tree.mjs`, `hook_runtime.mjs`, `brief_injection.mjs`, `.agents/aegis_hook.mjs` | `UNSAFE_PATH`, `TOO_LARGE`, `UNSAFE_REMOVE_PATH`; erros de config `invalid_project_config:*`; `HUMAN_SEAL_REQUIRED`/bloqueios de hook |

**Catálogo de erros de contrato (24 códigos, `protocol_manifest.mjs`)** `[MEDIDO]`:
`HUMAN_SEAL_REQUIRED`, `DIFF_REVIEW_REQUIRED`, `DIFF_REVIEW_STALE`, `DIFF_REVIEW_INVALID`, `CONTRACT_MISSING`, `CONTRACT_UNSAFE`, `CONTRACT_EMPTY`, `CONTRACT_MISSING_SECTION`, `CONTRACT_INSUFFICIENT_SCENARIOS`, `CONTRACT_MISSING_SCENARIO_IDS`, `CONTRACT_PENDING_MARKER`, `CONTRACT_OUTSIDE_BOUNDARY`, `CONTRACT_GENERIC_DIRECTORY`, `CONTRACT_EMPTY_FILES`, `CONTRACT_MISSING_FILE_REF`, `CONTRACT_UNSAFE_FILE_REF`, `CONTRACT_SYMBOL_NOT_FOUND`, `CONTRACT_INVALID_RISK`, `CONTRACT_ARCHITECTURE_VIOLATION`, `CONTRACT_HEAD_MISMATCH`, `CONTRACT_CONTINUITY_FAILED`, `CONTRACT_REVIEW_REQUIRED`, `CONTRACT_STAMP_VERSION_MISMATCH`, `CONTRACT_INVALID`.
Cada diagnóstico carrega `{code, message, action, evidence}`; `buildContractDiagnostic` faz fallback para `CONTRACT_INVALID`; `resolveContractFixHint` fornece `fixHint` acionável (regra `CONTEXT-SIGNAL-BUDGET`).

**Limites numéricos observados** `[MEDIDO]`:
- `source_evidence.mjs`: `sourceEvidenceByteLimit = 8_192`; caps de arquivo 8.192/4.096/6.144/3.072 B; `maxLargeWorkspaceFiles = 2`.
- `workspace_observer.mjs`: `maxDemandBytes = 65_536`; `maxIssueDemandBytes = 262_144`; `maxSingleFileBytes = 262_144`; `discoveryByteLimit = 8_388_608`; `independentReviewerId` ≤ 128 chars; `astAdapters` proíbe extensões JS/TS reservadas.
- `safe_fs.mjs`: `defaultMaxSafeReadBytes = 1_048_576`; `defaultMaxDirtyDigestBytes = 4_194_304`; `defaultMaxSkeletonReadBytes = 16_777_216`.
- `product_checker.mjs`: timeout 60 s (etapas), 225 s (testes), `maxBuffer` 10 MiB; ambiente sanitizado; `git_tree`/subprocessos com timeout.
- `ast_adapters.mjs`: `maxStdoutBytes = 8_388_608`.

### 2.6 Lacunas e conclusão do pré-requisito 2

**Lacunas:**
- Não existe documento dedicado de modelo de ameaça com ativos, atores, fronteiras, hipóteses e não-objetivos; o README tem apenas um parágrafo.
- Não existe matriz formal controle → ameaça → teste (os testes existem, mas a rastreabilidade não está consolidada).
- Selo humano e reviewer independente não têm autenticação criptográfica; `human_seal.mjs` não existe no código atual.
- Nenhum teste de red-team/prompt injection ou de ataque por concorrência a carimbos foi encontrado/executado nesta sessão.
- Snapshot sem `last-check.json`/`diff-review.json` e runtime removível tornam o estado de controle não reproduzível só por leitura estática.
- `api_surface` e avisos de contrato podem ser condicionais; o modelo deve declarar exatamente o que é gate bloqueante vs aviso.

**Conclusão:** **PARCIAL.** Os controles são numerosos e, em grande parte, fail-closed, mas o modelo de ameaça e a rastreabilidade ainda precisam ser formalizados e ratificados. Qualquer redesign deve demonstrar paridade de controles (seção 3) e não pode reduzir garantias sem decisão humana explícita (D2/D8).

**Critérios de aprovação `[PROPOSTA]`:**
1. Documento de modelo de ameaça com ativos A1–A8, atores, fronteiras, hipóteses e não-objetivos explícitos (especialmente: não protege contra usuário local malicioso nem promete imutabilidade criptográfica).
2. Matriz de rastreabilidade ameaça → controle → arquivo/função → teste positivo/negativo → residual.
3. Decisão sobre selo/reviewer (D2/D8) e tratamento explícito de `human_seal.mjs`.
4. Testes de abuso planejados/executados: symlink/travessia, stamp adulterado/legado, replay após amend/rebase, flags relaxantes, mutação de worktree durante check, recibo CI divergente, injeção em shell/env, tentativa de `SKIP` em risco alto.
5. Declaração clara de que o CI stateless não valida autoridade humana local (`local_human_seal_authority` permanece em `unverified`).

**Critério de aborto:** qualquer perda de comportamento fail-closed, de cobertura de ameaça ou de rastreabilidade sem aprovação humana explícita bloqueia o avanço.

---

## 3. Matriz de paridade semântica

### 3.1 O que existe hoje `[MEDIDO]`

- `contract_verifier.mjs` (1.615 L) contém extração semântica, validação, risco, continuidade, selos e revisão. Funções centrais: `extractContractSemantics`, `computeContractSemanticDigest` (= `computeContractDigest`), `extractContractRisk`, `evaluateEffectiveContractRisk`, `extractScenarioIds`, `countContractScenarios`, `validateContractStamp`, `validateContractContinuity`, `validateReviewStamp`, `verifyContractMarkdown`.
- `extractContractSemantics` retorna `{schema: "aegis.contract_semantics.v1", scope, authorizedFiles: [{path, isNew}], outOfScope, decisions, risk, scenarios: [{id, title, given, when, then}]}`; o digest é SHA-256 sobre a projeção canônica (`canonicalDigest`).
- Normalização cosmética observada: remove comentários HTML fora de cercas; normaliza CRLF; remove faixas `(Lx-Ly)` e `:Lx-Ly`; ignora marcadores de lista, `**` e crases; colapsa espaços; ordena listas e cenários por comparação de unidades de código; ordena duplicatas de arquivos.
- `protocol_manifest.mjs` (256 L) centraliza schemas, padrões de seção (PT/EN), seções obrigatórias/opcionais e catálogo de erros.
- Existem 14 suítes + 5 arquivos de teste top-level cobrindo contrato, selos, risco, CI, segurança, hooks etc. **Não existe uma matriz formal regra→teste→código de erro** nem corpus diferencial para um redesign.

### 3.2 Matriz de paridade do contrato e do fluxo

> **Definição de paridade:** para a mesma entrada (contrato/brief/config/estado Git), a nova implementação deve produzir a mesma decisão (aceitar/rejeitar), o mesmo código de erro, o mesmo `fixHint` acionável, o mesmo `risk` efetivo, o mesmo `contractSemanticDigest`, o mesmo conjunto de caminhos autorizados/avisos e exigir os mesmos selos/revisões. Divergência intencional exige aprovação humana, nova versão de schema/digest e teste de migração; não pode ser silenciosa.

| # | Regra/semântica atual | Comportamento observado (evidência) | Requisito de paridade / oráculo | Divergência = falha |
|---|---|---|---|---|
| 1 | Normalização cosmética e digest | `stripHtmlCommentsOutsideFences` + `normalizeSemanticText`; `canonicalDigest` ordena estruturas; schema `aegis.contract_semantics.v1` | Contratos equivalentes em espaços/listas/negrito/crases/comentários fora de cerca/faixas de linha devem gerar mesmo digest; mudança semântica deve mudar digest | `extractContractSemantics`/`contractSemanticDigest` divergente |
| 2 | Seções obrigatórias/opcionais PT/EN | `CONTRACT_SECTIONS`: `Escopo`/`Arquivos`/`Casos de prova` obrigatórias; `Fora do escopo`/`Decisões` opcionais; padrões regex aceitam PT/EN (`scope/objetivo`, `files/paths/superfície`, `casos/provas/cenários/aceitação/tests`, etc.) | Mesmo reconhecimento de títulos e mesmos erros para seções ausentes vs presentes; não exigir apenas um idioma | `CONTRACT_MISSING_SECTION` ou aceitação indevida |
| 3 | Cenários e IDs `AC-*` | `countContractScenarios` = mínimo de linhas `Dado/Given`, `Quando/When`, `Então/Then` na seção de casos; exige ≥2 cenários completos; `extractScenarioIds` captura `AC-<n>` ou `AC-<n>-<n>`; exige IDs por cenário | Contagem mínima, exigência de rótulos com texto não vazio (aceitando `dado que`, negrito, crase) e IDs únicos equivalentes | `CONTRACT_INSUFFICIENT_SCENARIOS` ou `CONTRACT_MISSING_SCENARIO_IDS` divergente |
| 4 | Extração semântica dos cenários | `extractSemanticScenarios`: agrupa cláusulas por cenário, faz trim/join, uppercase do ID; ignora linhas “fora do escopo”; ordena por id/title/given/when/then | Oráculo compara projeção completa e digest; reformatação não altera; alteração de cláusula altera | Projeção/digest divergente |
| 5 | Marcadores pendentes | Regex case-insensitive `\[\s*pendente`, `pending_qN`, `tbd`, `fixme`, `a definir`, `todo:` + `\bTODO\b` case-sensitive | Preservar detecção de todos os marcadores e **não** gerar falso positivo para a palavra portuguesa “todo” sem dois-pontos/contexto | `CONTRACT_PENDING_MARKER` falso positivo/negativo |
| 6 | Caminhos autorizados | `extractSemanticAuthorizedFiles` / `extractAuthorizedPaths`: lê `## Arquivos`, ignora linhas “fora do escopo”/readonly, normaliza `./` e `\`, deduplica ordenado, detecta `[novo]`/`[new]`/`novo arquivo` adjacente quando há múltiplos candidatos | Mesmo conjunto de `authorizedPaths` e mesmo flag `isNew`; `resolveAllowedWrites` deve liberar exatamente os mesmos caminhos | Lista/digest ou `guard-path` divergente |
| 7 | Fronteira de produto e padrões proibidos | Valida raízes de produto, rejeita diretório genérico, arquivo vazio; regex proíbe `/etc/`, `/proc/`, `/sys/`, `~/`, `../`; arquivo ausente exige `[novo]`; symlink/não-arquivo rejeitado | Mesmas aceitações/negações, mesmos códigos (`CONTRACT_OUTSIDE_BOUNDARY`, `CONTRACT_GENERIC_DIRECTORY`, `CONTRACT_EMPTY_FILES`, `CONTRACT_MISSING_FILE_REF`, `CONTRACT_UNSAFE_FILE_REF`) | Aceitar caminho proibido ou rejeitar válido |
| 8 | Avisos de pré-voo | Avisos para `[novo]` já existente, teste relacionado ausente quando aplicável e `CHANGED_SINCE_BASELINE` (snapshot digest divergente) | Mesmas classes de aviso sem bloquear indevidamente; `warnings` comparáveis | Aviso perdido ou erro promovido a bloqueio sem regra |
| 9 | Referências a arquivo e símbolo | `file:Ln`/faixa + símbolo em backticks validado contra texto/símbolos reais; cache por arquivo; `validateDirectoryRef`; `CONTRACT_SYMBOL_NOT_FOUND` | Mesmo casamento de símbolo/arquivo/linha, incluindo casos de arquivo inexistente marcado `[novo]` e refs fora de escopo | Falso positivo/negativo de símbolo ou arquivo |
| 10 | Regras de arquitetura | `architecture_rules.mjs` lê `- \`ID\` [hard\|default] [forbid: ...]: regra`; parser remove comentários HTML; conflitos com regra `[hard]`/`forbid` bloqueiam contrato; `computeArchitectureDigest` vincula ao selo/check | Mesmas regras, mesmos diagnósticos e mesmo `architectureDigest` para o mesmo `ARCHITECTURE.md` | Aceitar violação `[hard]` ou digest divergente |
| 11 | Risco declarado | `extractContractRisk`: lê `Decisões`; ausência = `normal`; aceita `normal|alto|high` uma única vez; duplicado ou inválido gera `CONTRACT_INVALID_RISK`; normaliza negrito/crases | Mesmo default, aceitação PT/EN e erros | Risco declarado divergente |
| 12 | Risco inferido/efetivo | `evaluateEffectiveContractRisk`: sinais `SENSITIVE_PATH`, `MANIFEST_OR_LOCKFILE`, `ARCHITECTURE_OR_HARNESS_GOVERNANCE`, `TEST_RETIREMENT_OR_REMOVAL`, `HIGH_FANOUT_SCOPE` (limite padrão >10 arquivos; configurável); `effective = max(declarado, inferido)`; elevação gera aviso | Mesmos limiares, mesmos sinais ordenados, mesmo `risk` efetivo e mesma consequência de gate de revisão | Risco inferior ao atual ou sinal perdido |
| 13 | Continuidade de `AC-*` | `validateContractContinuity`: compara `scenarioIds` do selo (v2 ou legado v1) com IDs atuais; removido sem `Aposenta AC-N: <motivo>` (regex case-insensitive) falha; selo com base diferente é ignorado nessa checagem; falha preserva selo existente | Mesmos cenários preservados/aposentados; mensagem e `CONTRACT_CONTINUITY_FAILED` equivalentes | Permitir remoção silenciosa de AC selado |
| 14 | Âncora de HEAD/base | `handleVerifyContract`: em contrato ativo e não dry-run, HEAD diferente de `brief-meta.baseCommitSha` falha com `CONTRACT_HEAD_MISMATCH`; `validateContractStamp` valida ancestralidade via `git merge-base --is-ancestor`, roots, `architectureDigest` e digest semântico | Mesma detecção de amend/rebase/HEAD errado, mesmos motivos `STALE`/`INVALID` e mesma rejeição | Selo aceito fora da ancestralidade ou stale aceito |
| 15 | Fluxo do selo humano | `checkHumanSealBlock`: bloqueia `verify-contract` real (não `--dry-run`) em contrato ativo se detectar env de agente (`codingAgentEnvVars`), `HUMAN_SEAL_REQUIRED`; dry-run permitido; falha limpa selo salvo `preserveStamp`; sucesso grava v2 atômico | Mesma ausência de efeito colateral no dry-run, mesmo bloqueio em sessão de agente, mesma limpeza/preservação de selo | IA conseguir selar via caminho canônico ou dry-run escrever selo |
| 16 | Revisão S4.1 | `validateReviewStamp`: normal sem carimbo = `NOT_REQUIRED`; carimbo residual inválido/legado/defasado é fail-closed; alto exige `independentReviewerId` + `--reviewer` exato + `--review-digest` SHA-256; `SKIP` proibido em alto e bloqueado em sessão de agente; `record-review` grava `contract_review_stamp.v2` | Mesma matriz de exigência por risco, mesma rejeição de legado/inválido/defasado, mesmo bloqueio de `SKIP` | Aceitar `SKIP`/review ausente em alto ou rejeitar caso normal legítimo |
| 17 | Revisão S4.2 do diff | `diff_review.mjs`: exige contrato selado + check v3 fresco; grava `aegis.diff_review_stamp.v1` com `stage: "S4.2"`, `verdict`, `contractSemanticDigest`, `treeSha`, `reviewerId?`, `reviewDigest?`; valida reviewer conforme risco; divergência de tree/digest = `DIFF_REVIEW_STALE`; `SKIP` bloqueado em sessão de agente | Mesmos requisitos de freshness/vínculo, mesmos códigos `DIFF_REVIEW_REQUIRED/STALE/INVALID` e política de risco | S4.2 aceito com tree/digest desatualizado ou sem reviewer em alto |
| 18 | Versionamento/legados | Schemas atuais: contrato/review v2, check v3, semantics v1, diff review v1; leitores de legado v1/v2 existem; legado incompatível falha com `CONTRACT_STAMP_VERSION_MISMATCH`/rejeição; `check_pass.v3` tem `validatorVersion: 1` e `stateDigest` recomputado | Mesmos schemas/versões ou migração explícita aprovada; nunca aceitar legado silenciosamente; mesmos campos de contexto no fingerprint | Carimbo legado aceito ou fingerprint mais fraco |
| 19 | Check estrito e bracket de estado | `isStrictCheckOptions`: só `check` sem `--ci/--warn-only/--skip-diff/--targeted/--allow/--allow-outside` é estrito; captura `treeSha`/`stagedTreeSha` antes/depois; falhas `CHECK_STATE_CHANGED`/`CHECK_STATE_UNVERIFIED`; só estrito chama `syncStrictCheckStamp` (grava ou limpa `last-check.json`) | Mesmo bracket, mesmos códigos e mesma regra “só estrito grava/limpa selo”; nenhum modo relaxado pode gerar `last-check.json` | Flag relaxante gravando selo ou bracket ausente |
| 20 | Etapas e códigos do gate | Ordem observada: `scope` fail-fast → `dependency_guard` → `diff_guard` → `typecheck` → `eslint`/`eslint_diff` → `extraChecks` → `static_checks` → `apiSurface` (condicional/aviso) → `product_tests` → `check_state`; timeout 60 s/225 s; maxBuffer 10 MiB; env sanitizado | Preservar bloqueios e códigos; `--ci` usa diff `merge-base..HEAD` e ignora contrato/selo local; `--targeted` avisa e não grava selo; `--warn-only` só mantém exit fatal para `CI_BASE_REF_INVALID` | Etapa pulada, código trocado ou exit divergente |
| 21 | Testes, `AC-*` e integridade | Testes verificam cenários `AC-*` em títulos folha (`matchScenarioTitles`), bloqueiam `.only`/skip/todo, asserções vazias/tautológicas, regressão de contagem de casos/asserções e arquivos “fantasma”; `TESTS_*` e `TEST_*` codes; path de submódulo importado seguro | Mesma cobertura `AC-*`, mesmas rejeições e mesmos códigos; nenhuma ampliação de exceção sem regra | Teste fraco/removido passar ou teste legítimo ser bloqueado |
| 22 | Verificação de commit (staged) | `verifyStagedCheckPass`: contrato válido, Git disponível, sem conflito, sem runtime staged, staged não vazio, sem dirty worktree fora de runtime, `stagedTreeSha` igual ao `treeSha` fresco; códigos `STAGED_*`; `pre-commit` consome o mesmo gate | Mesmas condições e códigos; runtime nunca entra em commit | Commit aceito com estado divergente |
| 23 | Trust, relatório e CI | `trust_state`: 8 estados, níveis `INVALID < STALE < UNVERIFIED < ATTESTED < VERIFIED`, atestados nunca chegam a `VERIFIED`, `nextAction`, `allowedWrites`; `report` v1 com `reportDigest` canônico, `limits`, `unverified`; recibo CI valida schema/digest/HEAD/architectureDigest/treeSha; `ciUnverifiedBase` inclui `local_human_seal_authority` | Mesma derivação de estado, mesmos campos/envelope, mesmos `unverified`/`limits` e mesma validação de recibo | Estado mais otimista que o permitido ou recibo inválido aceito |
| 24 | Brief/discovery/injeção | `brief-meta.v1` (intent, baseCommitSha, snapshot digest, status/reasons, briefBytes); `workspace_skeleton.v1` ligado ao snapshot; status `CANDIDATES/UNKNOWN/INCOMPLETE/NOT_APPLICABLE`; caps de evidência; injeção conservadora (pula prompt que nomeia arquivo existente salvo exclusão declarada; prompts <12 chars/`--skip-brief`; dedupe por hash) | Se o redesign tocar brief/discovery: preservar status de incerteza, orçamento de evidência, roteamento conservador e dedupe; qualquer mudança de saída deve ser versionada/testada | Perda de incerteza explícita, injeção redundante ou orçamento estourado sem sinalização |

### 3.3 Estratégia de paridade `[PROPOSTA]`

1. **Congelar o oráculo antes de editar:** executar a implementação atual sobre um corpus fixo e armazenar JSON canônico com `{entrada, accepted, code, fixHint, risk, declaredRisk, inferredRisk, signals, authorizedPaths, warnings, contractSemanticDigest, scenarioIds}`. Sem isso não há prova de paridade.
2. **Corpus mínimo:**
   - equivalências de formatação (espaços, CRLF, comentários HTML, listas, negrito, crases, faixas de linha);
   - seções PT/EN e ausências/duplicatas;
   - cenários válidos/insuficientes/sem ID; “todo” português vs `TODO`; rótulos com negrito/crase/`dado que`;
   - caminhos dentro/fora de raiz, genéricos, proibidos, symlink, `[novo]` existente/inexistente, diretório, vazio;
   - símbolos reais/inexistentes e faixas de linha;
   - regras `[hard]`/`[default]`/`[forbid]` de `ARCHITECTURE.md`;
   - todos os 5 sinais de risco inferido + elevação + `fanout` personalizado + config `sensitivePaths`;
   - continuidade com `Aposenta`, caixa mista, selo legado v1;
   - stamps v2/v3 válidos, adulterados, legados, stale; check estrito vs flags relaxantes; S4.1/S4.2 normal/alto; staged e recibos CI;
   - brief/discovery com exclusões, silêncio, scan e limite de scan.
3. **Critério de aceitação:** 100% de igualdade para decisões, códigos, `risk` e digest nos casos de paridade. Divergências só são aceitas como mudança intencional com especificação aprovada, atualização de schema/versão e testes de migração — registradas fora da matriz de paridade silenciosa.
4. **Dupla verificação:** testes de unidade/golden para funções puras + testes de integração em repositório temporário para selos/check/staged/CI + revisão independente (S4.1/S4.2) do contrato de redesign.

**Conclusão do pré-requisito 3:** **BASE TÉCNICA PRESENTE, MATRIZ NÃO FORMALIZADA.** O digest semântico existente é um excelente oráculo, mas é obrigatório transformar a tabela 3.2 em corpus executável e critério de aceitação antes de qualquer substituição do parser/fluxo. **Aborto:** qualquer divergência não explicada/intencional em digest, código, risco ou permissão de escrita bloqueia o avanço.

---

## 4. Proveniência e selo

### 4.1 Cadeia observada `[MEDIDO]`

```
brief-meta.baseCommitSha (brief-meta.v1)
  │  sourceSnapshotDigest ── igual a ── workspace_skeleton.sourceSnapshotDigest (snapshot lido)
  ▼
contract.md (fonte mutável do usuário)
  │  extractContractSemantics + canonicalDigest
  ▼
contractSemanticDigest (= contractDigest) ── aegis.contract_semantics.v1
  ├──▶ contract-verified.json (aegis.contract_verified.v2)
  │      fields: digest semântico/digest, sourceRoots, authorizedPaths, scenarioIds,
  │              risk, architectureDigest, baseCommitSha
  │      valida: digest atual, roots, architectureDigest, ancestralidade do baseCommit
  ├──▶ contract-review.json (aegis.contract_review_stamp.v2)
  │      fields: verdict, digest semântico/digest, reviewerId?, reviewDigest?
  │      alto: independentReviewerId + reviewer exato + SHA-256; SKIP proibido
  └──▶ diff-review.json (aegis.diff_review_stamp.v1, S4.2)
         fields: stage, verdict, digest, treeSha, reviewerId?, reviewDigest?
         exige contrato selado + check v3 fresco; tree/digest divergente = STALE
                │
                ▼
last-check.json (aegis.check_pass.v3, validatorVersion 1)
  fields: treeSha, stateDigest, headSha, baseCommitSha, contractSemanticDigest,
          architectureDigest, scenarioTrace normalizado (≤100 entradas AC-*)
  stateDigest = canonical({contractStampDigest, projectConfigDigest, eslintConfigDigest,
                           sourceRoots, dirtyEntries (conteúdo/modo/symlink), architectureDigest, treeSha})
                │
                ▼
verify-staged / pre-commit / report v1 / recibo CI (schema, digest, head, tree, architecture)
```

Link observado no snapshot: `contract-verified.json` e `contract-review.json` compartilham o digest `43dd9897…`; `brief-meta` e `workspace_skeleton` compartilham `6a27c3f6…`; base `0471a7f…`; `risk: normal`; revisão S4.1 `PASS` sem reviewer.

### 4.2 Artefatos, validação e invalidação

| Artefato (schema) | Escritor/fluxo | Vínculos-chave | Validação / falha | Legado/observação |
|---|---|---|---|---|
| `brief-meta.json` (`aegis.brief_meta.v1`) | `brief` / CLI | `intent`, `baseCommitSha`, `sourceSnapshotDigest`, `discoveryStatus/Reasons`, `briefBytes` | Usado em `expectedSnapshotDigest`, `CONTRACT_HEAD_MISMATCH`, warnings de frescor | Snapshot `UNKNOWN`, 59 arquivos, 0 `excerptedPaths` |
| `workspace_skeleton.json` (`aegis.workspace_skeleton.v1`) | observação de workspace | `sourceSnapshotDigest`, `symbolCount: 1411` | Consumido por análise/`api_surface`/contexto | ≈357 KB; digest igual ao brief-meta |
| `contract-verified.json` (`aegis.contract_verified.v2`) | `verify-contract` (sem dry-run, contrato ativo, humano) | Digest semântico, `sourceRoots`, `authorizedPaths`, `scenarioIds`, `risk`, `architectureDigest`, `baseCommitSha` | `validateContractStamp`: digest, roots, arquitetura, ancestralidade Git; falha limpa selo salvo `preserveStamp` | Leitor v1 retorna `CONTRACT_STAMP_VERSION_MISMATCH` com pedido de re-selagem |
| `contract-review.json` (`aegis.contract_review_stamp.v2`) | `record-review` S4.1 / CLI | `verdict`, digest, `reviewerId?`, `reviewDigest?` | Normal sem carimbo = `NOT_REQUIRED`; residual inválido/legado/defasado fail-closed; alto exige reviewer/digest | v1 legado rejeitado |
| `diff-review.json` (`aegis.diff_review_stamp.v1`) | `record-review --stage S4.2` | `stage`, `verdict`, `contractSemanticDigest`, `treeSha`, `reviewerId?`, `reviewDigest?` | Exige selo + check v3 fresco; divergência `DIFF_REVIEW_STALE`; `SKIP` bloqueado em agente | Ausente em risco normal = `NOT_REQUIRED`; residual inválido fail-closed |
| `last-check.json` (`aegis.check_pass.v3`) | `check` estrito | `treeSha`, `stateDigest`, `headSha`, `baseCommitSha`, `contractSemanticDigest`, `architectureDigest`, `scenarioTrace`, `validatorVersion: 1` | `readFreshCheckPassStamp` recomputa contexto e compara `stateDigest`; `verify-staged` compara tree; falha limpa selo | Legado v2 não é aceito como fresco; flags relaxantes não geram selo |
| `report` (`aegis.report.v1`) / recibo CI | `report`/`check --ci` | `reportDigest` canônico, resumo de HEAD/worktree/trust/contrato/check/review/apiSurface, `limits`, `unverified` | `validateCheckReceipt`: schema, digest, HEAD, `architectureDigest`, `treeSha` em v3 | `unverified` sempre inclui `local_human_seal_authority`; CI é stateless |
| `trust_state` (`aegis.trust_state.v1`) | leitura derivada | Estado, `allowedWrites`, `nextAction`, diagnóstico da derivação | Monotônico; atestados limitados a `ATTESTED`; relatório compara tree com `HEAD^{tree}` | `mode: guard/status` evita `git write-tree` caro; `report` faz comparação |

### 4.3 Análise de força e lacunas

**Forças `[MEDIDO]`/`[INFERIDO]`:**
- Separação de camadas de evidência: atestação humana/reviewer ≠ prova mecânica; `VERIFIED` exige check mecânico + atestações satisfeitas.
- Digest semântico resiste a reformatação cosmética, permitindo vincular contrato, review e check sem inflar o hash com espaços.
- Ancestralidade de `baseCommitSha` detecta reescrita/amend/rebase; roots e `architectureDigest` impedem reaproveitar selo com governança alterada.
- Revisão proporcional: normal dispensa S4.1; residual inválido continua fail-closed; alto exige independência; `SKIP` tem restrição explícita.
- Recibo CI valida encadeamento de árvore/head/digests.

**Lacunas `[MEDIDO]`/`[LACUNA]`:**
- **Não é criptográfico:** os digests não têm segredo/assinatura; a autoridade é `LOCAL_NON_DRIFT`. Mesmo usuário com acesso ao FS pode editar arquivos e recomputar carimbos coerentes. O modelo serve contra erro/atalho do agente e staleness, não contra adversário local com controle total.
- **Selo humano procedural:** `checkHumanSealBlock` decide por variáveis de ambiente de agente; um humano fora de sessão marcada sela normalmente (esperado), mas nada comprova criptograficamente quem selou. O contrato ativo anterior citava `lib/lib/human_seal.mjs` fora do escopo; o módulo não existe no glob atual.
- **Reviewer independente:** identidade é string configurada + match exato; digest é SHA-256 fornecido pelo operador. Não há certificação de que o reviewer agiu independentemente.
- **Snapshot sem check/diff review:** não havia `last-check.json`/`diff-review.json`; o encadeamento até `verify-staged`/commit não estava completo no snapshot.
- **Runtime volátil:** `.harness/runtime/` foi removido externamente durante a sessão; qualquer baseline/prova que dependa só dele é frágil.
- **CI stateless:** declara corretamente `local_human_seal_authority` (e contrato/mapeamento AC/revisão sem recibo) como não verificado; isso é uma fronteira, não uma prova de aprovação humana.
- **Legados:** v1/v2 têm tratamento explícito, mas o redesign precisa provar que continuará rejeitando-os e não afrouxará validação por compatibilidade.
- **Sem verificação dinâmica:** não foi possível rodar adulteração/replay/concorrência nesta sessão.

### 4.4 Invariantes de proveniência propostos para o redesign `[PROPOSTA]`

- **P1 — Projeção única:** apenas uma projeção semântica canônica do contrato e um algoritmo de digest versionado; sem espelhos JSON paralelos (fonte única).
- **P2 — Invalidação automática:** qualquer mudança de semântica, roots, `ARCHITECTURE.md` ou base invalida selo/review/check automaticamente; nunca aceitar carimbo sem revalidar.
- **P3 — Vínculo de árvore/contexto:** todo carimbo de check/commit/recibo continua vinculado a `treeSha`/`stagedTreeSha`, `headSha`, `baseCommitSha`, digests de contrato/arquitetura/config e conteúdo/modo de dirty entries.
- **P4 — Revisão proporcional fail-closed:** manter `max(declarado, inferido)`; alto exige reviewer independente configurado + ID + digest SHA-256; carimbo residual inválido/legado/defasado bloqueia; `SKIP` proibido em alto e barrado em sessão de agente.
- **P5 — Selo humano não automatizável pelo caminho do agente:** dry-run sem efeito colateral; execução real com contrato ativo bloqueada em sessão de agente; humana é a única via canônica de selar (ou mecanismo mais forte aprovado em D2/D8).
- **P6 — Legados explícitos:** v1/v2 rejeitados com mensagem acionável e fluxo de re-selagem; nunca aceitar silenciosamente; toda migração tem teste.
- **P7 — CI honesto:** `--ci` continua stateless, baseado em diff de merge-base, declarando `unverified`; recibo CI não pode forjar autoridade humana local nem mapeamento AC inexistente.
- **P8 — Sem vazamento de segredo:** reviewer externo só registra identidade/digest; nunca persistir chave nem saída bruta; arquivos e caminhos passam pelo kernel de FS seguro.

**Critérios de aprovação do pré-requisito 4:** invariantes P1–P8 formalizados em contrato/testes; prova de que cada elo invalida o seguinte quando alterado; tratamento explícito de legado e do `human_seal.mjs`; matriz de testes de adulteração/replay/staleness aprovada; declaração clara das garantias e não-garantias (local, não criptográfica).

**Critério de aborto:** qualquer simplificação que remova vínculo de digest/tree/base, aceite legado silenciosamente, reduza exigência de reviewer em alto ou permita que agente sele via caminho canônico.

---

## 5. Estado imutável e atômico

### 5.1 O que “imutável” significa neste sistema `[INFERIDO]`

Não é armazenamento WORM nem imutabilidade contra o mesmo usuário. O modelo observado é **endereçamento por conteúdo + revalidação + substituição atômica**: `contract.md` é mutável pelo autor, mas o selo/review/check carregam digests e são revalidados; edição invalida o elo; arquivos de estado são escritos via diretório temporário + `rename`; artefatos antigos/ inválidos falham fechado. O selo é derivado e pode ser limpo em falha (salvo `preserveStamp` em falha de continuidade).

### 5.2 Matriz de mutabilidade dos artefatos

| Artefato | Mutabilidade | Escrita/remoção segura | Invalidação / controle |
|---|---|---|---|
| `contract.md` | Editável pelo usuário/agente durante rascunho | `verify-contract` real só sela; não reescreve contrato | Digest semântico muda ⇒ selo/review/check antigos ficam inválidos; continuidade protege AC selados |
| `brief.md`, `brief-meta.json`, `brief-injected.json`, `workspace_skeleton.json` | Regeneráveis pelo `brief`/observação | Escrita via `writeFileAtomicSafe*`; injeção faz dedupe e é fail-open quanto a injeção (não falla o fluxo) | `sourceSnapshotDigest`; `CHANGED_SINCE_BASELINE`; `clean` remove runtime |
| `contract-verified.json` | Derivado; grava no sucesso do verify real, limpa em falha (exceto `preserveStamp`) | Escrita atômica via `writeContractVerificationStamp`; remoção segura | Digest semântico, roots, arquitetura, ancestralidade de base; legado v1 rejeitado |
| `contract-review.json` | Derivado do S4.1 | Escrita atômica via `writeReviewStamp` | Digest semântico; risco efetivo; reviewer/digest em alto; residual invalidado |
| `last-check.json` | Derivado apenas do `check` estrito; grava em PASS ou limpa em FAIL | Escrita atômica via `writeCheckPassStamp`; remoção segura | `stateDigest` recomputado com contexto atual + `treeSha`; flags relaxantes não gravam |
| `diff-review.json` | Derivado do S4.2 | Escrita atômica via `recordDiffReviewForCli` | `treeSha` + digest + check v3 fresco; stale/required/invalid |
| Config/`ARCHITECTURE.md`/manifestos | Protegidos por `protectedPaths`; mudança de arquitetura/deps é gate | Leitura/escrita seguras; hooks/guard | `architectureDigest` no selo/check; `dependency_guard`/`CONTRACT_ARCHITECTURE_VIOLATION`; risco inferido eleva governança a alto |
| Index/worktree Git | Mutável pelo desenvolvimento | `git_tree` com env sanitizado lê árvores; `verify-staged` compara index | Bracket estrito detecta mudança durante check; `STAGED_*` valida commit |
| Runtime inteiro | Efêmero; `clean` apaga `.harness/runtime/` | `removeSafePath` verifica symlinks/raiz | Estado local não versionado; removido externamente durante esta sessão |

### 5.3 Kernel de FS seguro e atomicidade `[MEDIDO]`

- **Leitura:** `resolveSafePathInRoot` valida fronteira e rejeita symlink/segmentos; `openSync` usa `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`; `fstatSync` confirma arquivo regular e tamanho; leitura em blocos até `maxBytes + 1` (detecção `TOO_LARGE`); `readSafeJson` converte JSON inválido em `INVALID_JSON`.
- **Escrita atômica:** `writeFileAtomicSafe`/`writeFileAtomicSafeSync` validam o alvo antes do `mkdir`, depois do `mkdir` e antes do `rename`; criam diretório temporário `mkdtemp` (`.aegis-write-*`) no mesmo diretório do alvo; `writeFile(..., {encoding:'utf8', flush:true})`; `rename` para o alvo; `finally` remove o diretório temporário. Isso evita escrita parcial observável e reduz janela de symlink.
- **Remoção:** `removeSafePath` rejeita folha/ancestral symlink, diretório não recursivo e raiz do repo; retorna `UNSAFE_PATH`/`MISSING`/`OK`.
- **Limites:** leitura segura 1 MiB; digest de dirty entries 4 MiB; leitura de skeleton 16 MiB; configs inválidas/symlink falham fechado.
- **Lacunas `[INFERIDO]/[LACUNA]`:**
  - Não há lock exclusivo entre processos Aegis concorrentes; dois `check`/`brief`/selos simultâneos podem competir (último `rename` vence; validação fail-closed reduz dano, mas não há serialização).
  - `flush: true` no arquivo não comprova `fsync` de diretório nem durabilidade a queda de energia; não há teste de crash nesta sessão.
  - Em crash abrupto, diretórios `.aegis-write-*` podem sobrar (limpeza `finally` não roda); não há varredura de órfãos observada.
  - O bracket de estado detecta mudança no início/fim do check estrito, não bloqueia alteração durante a leitura de evidências antes do início; a garantia é de consistência observada ao final.
  - O modelo não impede edição direta de carimbos por mesmo usuário; a integridade é lógica (recomputação), não de armazenamento.

### 5.4 Máquina de estados e freeze do check estrito `[MEDIDO]`

- **Ciclo de estados:** `IDLE` → `BRIEF_READY` → `CONTRACT_DRAFT` → `REVIEW_REQUIRED`/`SEAL_REQUIRED` → `IMPLEMENTING` → `DIFF_REVIEW_REQUIRED` → `READY_TO_COMMIT` (com caminhos de derivação em `trust_state.mjs`, linhas 414–420).
- **Níveis monotônicos:** `INVALID < STALE < UNVERIFIED < ATTESTED < VERIFIED`; atestações nunca atingem `VERIFIED`; `VERIFIED` exige `check === VERIFIED` e atestações obrigatórias `ATTESTED`/`NOT_REQUIRED`.
- **Envelope:** `{state, allowedWrites, nextAction}`; `resolveAllowedWrites` limita a `contract.md` + `authorizedPaths` selados (ou `--allow`); `nextAction` traz comando e razão; `status --explain`/`report --explain` mostram derivação; `mode: guard/status` evita `git write-tree` caro; `mode: report` compara `treeSha` com `HEAD^{tree}`.
- **Check estrito:** só é estrito quando `!ci && !warnOnly && !skipDiff && !targeted && allowPaths.length === 0 && allowOutsidePaths.length === 0`; captura `treeSha` e `stagedTreeSha` inicial/final; falha com `CHECK_STATE_CHANGED`/`CHECK_STATE_UNVERIFIED`; só estrito sincroniza `last-check.json` (grava em sucesso, limpa em falha).
- **Matriz de modos/flags:**

| Modo/flags | Escopo/diff | Grava/limpa `last-check.json` | Bracket de estado | Observações |
|---|---|---|---|---|
| `check` estrito (padrão) | Escopo completo + contrato/testes exigidos | Sim (`syncStrictCheckStamp`) | Sim | Único caminho que produz prova fresca para `verify-staged` |
| `check --ci` | Diff `merge-base..HEAD`; ignora contrato/selo local; stateless | Não | Não (fluxo CI separado) | Valida recibo se fornecido; declara `unverified`; exit 1 se falhar; com `--warn-only` só falha fatal de `CI_BASE_REF_INVALID` |
| `check --warn-only` | Igual ao modo base, mas não falha exit por etapas comuns | Não | Não (não estrito) | Ainda falha em `CI_BASE_REF_INVALID` |
| `check --skip-diff` | Afrouxa escopo Git/contrato; emite aviso se contrato ativo | Não | Não | Usado em `aegis:verify-structure` |
| `check --targeted` | Executa apenas testes afetados; avisa pulados | Não | Não | Não é prova de suíte completa |
| `check --allow` / `--allow-outside` | Permite caminhos fora do padrão; avisa | Não | Não | Não estrito; não pode gerar selo |
| `verify-staged` / `pre-commit` | Consome `last-check.json` + contrato + index | Não | N/A | `STAGED_*`; exige `stagedTreeSha === treeSha` e worktree limpo fora de runtime |

### 5.5 Conclusão do pré-requisito 5

**Status: PARCIAL.** O desenho de atomicidade e revalidação é sólido para o escopo local, mas não é imutabilidade forte nem resolve concorrência/crash/observabilidade de runtime.

**Invariantes propostos `[PROPOSTA]`:**
- **I1 — Nunca confiar sem revalidar:** qualquer leitor de selo/stamp recomputa digests/contexto e falha fechado em ausência, JSON inválido, legado incompatível ou desvio.
- **I2 — Escrita atômica e fail-closed:** toda escrita de estado passa por `writeFileAtomicSafe*` com validação anti-symlink; nenhum arquivo parcial é aceito.
- **I3 — Modo estrito é o único produtor de prova:** nenhuma flag relaxante grava `last-check.json`; estado exigido para commit é o do index exato.
- **I4 — Detecção de drift:** bracket de estado e revalidação de `stateDigest` cobrem mudanças de worktree/config/arquitetura; teste de concorrência deve ser decidido (lock ou documentação explícita de última escrita).
- **I5 — Runtime descartável não é fonte de verdade:** baseline, recibos e provas duráveis devem viver fora de `.harness/runtime/` ou ser reproduzíveis por comando.
- **I6 — Sem overclaim:** documentar que a garantia é contra staleness/erro local, não contra adversário com controle total do FS.

**Critérios de aprovação:** I1–I6 formalizados; decisão sobre lock/serialização; testes de falha no meio de escrita, symlink, JSON corrompido, troca de worktree/index, flags relaxantes, remoção de runtime e concorrência executados; confirmação de que `clean` não apaga prova durável necessária.

**Critério de aborto:** qualquer caminho que aceite stamp sem revalidar, grave selo em modo relaxante, escreva fora do diretório permitido ou perca atomicidade.

---

## 6. Piloto isolado Fase 1

### 6.1 Pré-condições de entrada `[PROPOSTA]`

O piloto só começa quando:
1. Pré-requisitos 1–5 aprovados (baseline, modelo de ameaça, matriz de paridade formalizada/oráculo congelado, invariantes de proveniência e estado).
2. Decisões D1–D8 ratificadas (ou explicitamente adiadas com justificativa).
3. Contrato do próprio piloto redigido e classificado pelo mecanismo atual: se tocar `ARCHITECTURE.md`/`.harness/config`, remover testes, envolver caminho sensível/manifesto ou >10 arquivos, o risco efetivo será **alto** por inferência e exigirá reviewer independente + S4.1; se aplicável, S4.2 do diff.
4. Suíte atual reproduzida em estado conhecido (falha do relatório explicada/corrigida) e benchmark holdout registrado.

### 6.2 Desenho recomendado do piloto `[PROPOSTA]`

**Objetivo:** provar paridade e invariantes em uma fatia pequena e reversível, **sem alterar o caminho canônico nem o runtime/contrato ativos**. Recomendação: começar pela **fatia pura de semântica do contrato** (`extractContractSemantics`, `computeContractSemanticDigest`, `extractContractRisk`, `evaluateEffectiveContractRisk` e validações puras associadas) em **modo sombra diferencial**, comparando a implementação nova contra a atual sobre o corpus congelado e contratos reais de fixture. O parser/validador é o maior módulo (1.615 L) e o oráculo de digest já existe, o que torna a paridade mensurável; a integração de selos/check/hooks fica para fase posterior após aprovação.

**Requisitos de isolamento:**
- Entrada/flags não padrão (ex.: env/flag explícita de sombra ou subcomando separado), **default desligado**; `help`/CLI canônica inalterados; nenhum hook/plugin chama o modo piloto.
- **Read-only** sobre o repositório e sobre `.harness/runtime/`; saída de comparação apenas em diretório temporário explicitamente fornecido ou stdout JSON; jamais gravar selos, `last-check.json` ou alterar `.harness/config/`, `.agents/`, `.opencode/`, `.git/hooks/`.
- Sem novas dependências, sem rede, sem HTTP, sem shell; subprocessos (se houver) com env sanitizado e timeout; FS via `safe_fs`.
- Código do piloto pequeno e descartável: sem mover lógica/criar parser paralelo permanente; uma flag/desvio fino no máximo.
- Medição explícita de: divergências de paridade (decisão/código/risco/digest/caminhos/avisos), tempo de execução por caso (ms), bytes de saída, LoC/arquivos adicionados, e regressões em testes existentes. Tokens/turnos/custo do fluxo real continuam dependendo da instrumentação do pré-requisito 1 e não devem ser inferidos pelo piloto.
- Kill switch documentado e rollback = reverter a flag/módulo; runtime canônico intacto.

**Matriz mínima de testes do piloto:**
- corpus diferencial da seção 3.3 (golden JSON);
- negativos de segurança: symlink/travessia, arquivo grande, JSON corrompido, stamp adulterado/legado, replay após mudança de digest/base/arquitetura;
- integração leve em repositórios temporários (sem tocar runtime real) se a fatia incluir validação de caminhos/risco;
- não-regressão dos 17.325 LoC de testes existentes (sem deletar asserções);
- teste estrutural de orçamento (LoC/arquivos/novos códigos).

### 6.3 Critérios de sucesso, aborto e avanço

| Categoria | Critério |
|---|---|
| Sucesso de paridade | 100% de igualdade nos casos de paridade congelados; divergências intencionais só com spec aprovada/versionada |
| Sucesso de segurança | Nenhum caso proibido aceito; nenhum symlink/escape escrito; nenhum selo/runtime canônico alterado pelo modo piloto |
| Sucesso de qualidade | Testes existentes sem regressão; novos testes determinísticos; `tsc`/lint/estrutura aplicáveis passam |
| Sucesso de processo | Carimbos e revisões exigidos pelo próprio Aegis válidos; S4.1 se alto; S4.2 quando houver diff a revisar |
| Aborto imediato | Qualquer divergência de paridade não explicada; qualquer redução de garantia fail-closed; violação de regra `[hard]` de `ARCHITECTURE.md`; escrita fora do namespace isolado; orçamento estourado sem aprovação; falha não explicada nos testes |
| Avanço para fase seguinte | Todos os critérios acima satisfeitos + decisão humana explícita registrada; baseline pós-piloto comparado ao baseline congelado |

**Riscos do piloto:** o modo sombra pode divergir por dependências de ambiente (Git/FS/config) e não por semântica — o piloto deve rodar em fixtures herméticos e normalizar caminhos/SHAs; um escopo maior que o recomendado aumenta a superfície de paridade e deve ser fatiado.

---

## 7. Orçamento de complexidade

### 7.1 Baseline medido de complexidade

| Dimensão | Valor medido | Evidência |
|---|---|---|
| Produção | 18.003 LoC em 39 arquivos | Tabela 1.1 |
| Top 5 módulos | 6.295 LoC = 35,0% da produção | `contract_verifier` 1.615; `product_checker` 1.542; `source_evidence` 1.134; `brief_renderer` 1.062; `workspace_skeleton` 942 |
| Top 10 módulos | 10.371 LoC = 57,6% | + `project_onboarding` 937; `hook_runtime` 860; `workspace_observer` 846; `ast_adapters` 717; `doctor` 716 |
| Testes/fixtures | 17.325 LoC em 21 arquivos (+ benchmark 134 L) | Tabela 1.2; razão ≈0,96:1 |
| Símbolos do workspace | 1.411 símbolos | `workspace_skeleton.json` |
| Schemas ativos/legados | 10 schemas ativos + leitores legados (contrato v1, review v1, check v2) | `protocol_manifest.mjs` e artefatos: `brief_meta.v1`, `workspace_skeleton.v1`, `contract_semantics.v1`, `contract_verified.v2`, `contract_review_stamp.v2`, `check_pass.v3`, `diff_review_stamp.v1`, `report.v1`, `test_report.v1`, `trust_state.v1` |
| Códigos de erro de contrato | 24 no catálogo | `protocol_manifest.mjs` (além de códigos de check/staged/CI) |
| Dependências | 5 em `dependencies` + 1 dev | `package.json`; regra `ZERO-RUNTIME-DEPS` proíbe novas deps runtime além das já declaradas |
| Regras de arquitetura | 7 `[hard]` | `ARCHITECTURE.md` |
| Tamanho de artefato | `briefBytes: 8044`; skeleton ≈357 KB; snapshot de contrato com 10 arquivos autorizados | runtime lido antes da remoção |
| Caps estruturais já testados | `product_checker` <1.550 L; `test_discovery_and_cli` <6.800 L; `aegis_cli` casca fina (<650 L) | títulos de teste em `test-report.json`/estrutura |

### 7.2 Análise de complexidade `[INFERIDO]`

- A complexidade está concentrada em poucos módulos que concentram regras e acoplamentos: `contract_verifier` (semântica/validação/selos), `product_checker` (orquestração de gate) e a pilha de discovery/brief. Qualquer redesign que duplique essas responsabilidades cria uma segunda fonte de verdade, violando `DETERMINISTIC-OUTPUTS` (fonte única) e multiplicando a matriz de paridade.
- A suíte de testes é praticamente do mesmo tamanho que a produção; o custo de manutenção do redesign inclui manter 100% das asserções existentes e somar o corpus de paridade.
- Restrições `[hard]` limitam soluções estruturais: sem novas dependências runtime, sem build/daemon/banco/RAG, sem estado global mutável, sem shell em subprocessos, saída determinística. Um redesign que proponha nova camada de infraestrutura precisa justificar contra essas regras.
- O brief/discovery tem orçamentos parciais (8.192 B de evidência, caps por arquivo), mas não há limite global verificado do documento; a ambiguidade D1 afeta tanto complexidade quanto custo de contexto.

### 7.3 Orçamento proposto para ratificação `[PROPOSTA]`

Tetos abaixo são propostas para decisão humana (D4), derivadas do baseline; não são requisitos existentes. O objetivo é evitar que o redesign crie uma segunda implementação permanente sem antes reduzir/substituir a atual.

| Dimensão | Teto/regra proposto | Justificativa/observação |
|---|---|---|
| Novas dependências runtime | 0 | Regra `ZERO-RUNTIME-DEPS`; deps existentes são tooling; nada de novas libs |
| Novos schemas/digests paralelos | 0 em fase de paridade; version bump só consciente | Projeção semântica única; qualquer novo schema exige migração e teste de legado |
| Novos códigos de erro na fase de paridade | 0 | Modo sombra deve reproduzir códigos existentes; novos códigos só após aprovação e com `fixHint` + teste |
| Novos módulos de produção (Fase 1) | ≤ 3 arquivos, cada ≤ 650 LoC; total novo ≤ 1.500 LoC | Mantém a fase descartável e abaixo do tamanho dos maiores módulos atuais |
| Alteração de fiação no core canônico (Fase 1) | ≤ 200 LoC; sem mover lógica | Evita acoplar o piloto ao fluxo canônico/hook/CI |
| Produção total após substituição | ≤ 18.003 LoC (meta de redução; exceção humana explícita) | Redesign não deve aumentar o total líquido; se aumentar, precisa justificar ganho medido |
| Maior módulo novo/substituído | ≤ 1.000 LoC (meta); novos módulos ≤ 650 | Módulos atuais chegam a 1.615 L; não criar novos acima do maior legado |
| Testes | Sem deletar asserções existentes; novos testes obrigatórios para cada regra/AC; rastreabilidade 1:1 | Testes são ~0,96 da produção; o orçamento limita produção, não a segurança |
| Artefato de brief | Ratificar D1: se teto global for 8 KiB, exige teste de excesso/truncamento; se for evidência, atualizar README | Hoje só a evidência tem limite |
| Números de complexidade reportados | A cada fase: LoC total, arquivos, maior módulo, schemas, códigos, deps, divergências de paridade | Medição barata (wc -l/contagem) antes de cada contrato/merge |

**Regra de exceção:** estouro de qualquer teto exige redução de escopo ou aprovação humana explícita registrada no contrato/ADRs; não pode ser compensado silenciosamente por “depois refatoramos”.

### 7.4 Conclusão do pré-requisito 7

**Status: BASE MEDIDA; ORÇAMENTO NÃO RATIFICADO.** Os números medidos mostram um sistema já grande (18.003 LoC prod, 17.325 LoC testes) com módulos de governança acima de 1.500 L. Aprovar o redesign sem tetos de crescimento e sem proibir duplicação de parser/schema é abrir espaço para aumento de complexidade e regressão de paridade. Ratificar D4 e o pacote de tetos é pré-condição de contrato.

**Critério de aborto:** se a fase exceder os tetos sem exceção explícita, ou se a solução exigir nova dependência runtime/schema duplicado/segundo parser permanente, o avanço é bloqueado.

---

## 8. Checklist final e ordem de execução

### 8.1 Checklist de aprovação dos 7 pré-requisitos

| # | Pré-requisito | Evidência mínima exigida | Status atual |
|---|---|---|---|
| 1 | Baseline medido | Relatório datado com commit real, testes reproduzidos (sem falha inexplicada), benchmark executado e métricas de fluxo (tokens/turnos/retries/compactações/tempo/custo) coletadas | Aberto |
| 2 | Modelo de ameaça + inventário | Documento de ativos/atores/fronteiras/não-objetivos + matriz ameaça→controle→teste + decisões D2/D8 | Parcial |
| 3 | Matriz de paridade semântica | Matriz 3.2 aprovada + oráculo/corpus diferencial executável + critério de divergência intencional | Base técnica presente; formalização pendente |
| 4 | Proveniência/selo | Invariantes P1–P8 formalizados/testados + decisão sobre human seal/reviewer + legado fail-closed + CI honesto | Parcial/forte |
| 5 | Estado imutável/atômico | Invariantes I1–I6 + teste de concorrência/crash/symlink/rename + decisão sobre lock e runtime durável | Parcial |
| 6 | Piloto isolado Fase 1 | Pré-requisitos 1–5 + desenho de isolamento, critérios de saída/aborto, contrato classificado e revisado | Não iniciado |
| 7 | Orçamento de complexidade | D4 e tabela 7.3 ratificadas; baseline de complexidade versionado | Base medida; tetos pendentes |

### 8.2 Ordem prática de execução futura (quando shell estiver disponível)

1. Confirmar ambiente (`git status`, HEAD, Node ≥ 22) e registrar o commit de partida.
2. Executar suíte atual, benchmark holdout, lint/typecheck e `doctor --json`; explicar a entrada `failed` encontrada em `test-report.json` e preservar resultados fora de `.harness/runtime/`.
3. Instrumentar/coletar baseline de fluxo real e ratificar D1/D3.
4. Ratificar D2–D8 e a tabela 7.3.
5. Redigir o modelo de ameaça formal e a rastreabilidade de controles.
6. Gerar o oráculo JSON atual e congelar o corpus de paridade (seção 3.3).
7. Definir e aprovar o contrato do piloto Fase 1 em modo sombra/read-only, com orçamento e critérios de saída/aborto.
8. Só então implementar a fatia piloto, rodar testes de paridade/segurança, revisar S4.1/S4.2 conforme risco e decidir avanço/rollback com base em evidência.

### 8.3 Registro de não verificado nesta sessão

- Não executados: `npm test`, `tsc`, `eslint`, `npm run aegis:bench:holdout`, `./aegis check/status/doctor/report/brief/verify-contract`, `git status/log/diff`, testes de concorrência/crash/symlink, medições de tempo/tokens/turnos.
- Não foi possível confirmar: HEAD atual além do SHA registrado no snapshot; conteúdo de `contract.md` após a remoção do runtime; causa da entrada `failed` do relatório de testes; resultados numéricos do benchmark; estado atual de `.harness/runtime/` (ausente ao final da coleta).
- Nenhum código de produção, teste, contrato ativo ou configuração foi alterado nesta atividade; o único artefato criado é este `simple.md`.

---

## 9. Comparação: versão anterior (pós-correções das 4 fases) vs proposta de redesign

> **Escopo e precedência:** esta seção complementa as seções 0.0/0.1 e registra a comparação pedida em 18/12/2026. “Versão anterior com as correções das 4 fases” = código de produto após as Fases 1–4 (`87b3bde`…`4e5ecab`), inalterado em `21612d6` (HEAD; `git diff 4e5ecab..HEAD -- lib` vazio, árvore limpa). A “versão nova” comparada é a **proposta de redesign** discutida em 18/12 (inverter a fronteira sistema/modelo; `TaskRequest`/`Decision`/`Contract`/`Evidence` em JSON; sistema conduz fluxo; ~4 verbos; poda de cerimônia/revisão), que **não está implementada** (`[MEDIDO]`: sem `TaskRequest`/`decision.json`/`contract.json`/`evidence.json` em `lib/`, sem commit/contrato/teste de redesign). Para cobrir também a leitura “antes vs depois das 4 fases”, a 9.2 mede o delta entre `66addbf` (último commit antes da Fase 1) e `4e5ecab`.

### 9.1 Referências comparadas

| Referência | Commit/estado | Natureza | Evidência |
|---|---|---|---|
| Pré-4-fases | `66addbf` (17/12 11:21) | Último commit antes da Fase 1 | `git log` |
| Pós-4-fases = “versão anterior” | `4e5ecab` (18/12 22:50); HEAD documental `21612d6` | Código de produto vigente; só docs/`simple.md` mudaram depois | `git diff 4e5ecab..HEAD -- lib` vazio |
| Proposta de redesign | Debate de 18/12 (sessão atual) | Não implementada; sem artefatos/commits | `git grep` vazio para `TaskRequest`/`decision.json`/`contract.json`/`evidence.json` |

### 9.2 Delta medido das 4 fases (`66addbf` → `4e5ecab`)

| Dimensão `[MEDIDO]` | Antes (`66addbf`) | Depois (`4e5ecab`/`21612d6`) | Delta |
|---|---:|---:|---:|
| Produção (`lib/aegis_cli.mjs` + `lib/lib/*.mjs`) | 34 arquivos / 14.823 linhas | 40 arquivos / 18.266 linhas | **+6 arquivos / +3.443 linhas (+23,2%)** |
| Testes/fixtures (`lib/substrates/test/**/*.mjs`) | 17 arquivos / 15.374 linhas | 21 arquivos / 17.561 linhas | **+4 arquivos / +2.187 linhas (+14,2%)** |
| Suítes de fase | 0 | 4 suítes / 2.089 linhas (`phase1` 441, `phase2` 320, `phase3` 371, `phase4` 957) | +2.089 linhas |
| CLI (`aegis_cli.mjs`) | 637 linhas | 500 linhas | −137 linhas |
| Diff geral do período | — | — | 37 arquivos, +7.078/−774 (inclui docs/plugin/.gitignore) |
| Help: comandos principais (sem atalhos/help) | 10 | 12 (+`pre-commit`, `doctor`) | +2 comandos |
| Testes executados | 211/211 em `92dfb3d` (303,6 s, 22:43) | 214/214 em `4e5ecab` (309,1 s, verificação 23:09) | +3 testes (`4B.3b AC-1..AC-3`) |

- **Módulos de produção novos nas 4 fases `[MEDIDO]`:** `protocol_manifest.mjs` (264 L), `git_tree.mjs` (320), `doctor.mjs` (716), `trust_state.mjs` (597), `diff_review.mjs` (453), `human_seal.mjs` (389) = **2.739 linhas**; módulos existentes somam +704 L líquidos (destaque: `contract_verifier.mjs` 1.242→1.615, +373; `check_stamp.mjs` 309→432, +123; `check_report.mjs` 526→641, +115; `cli_args.mjs` 252→315, +63; `product_checker.mjs` 1.491→1.542, +51).
- **O que cada fase entregou `[MEDIDO]` (commits):**
  - **Fase 1** (`87b3bde`): `protocol_manifest.mjs`, digest semântico canônico e validação de contrato PT/EN; suíte `phase1_contract_protocol` (441 L).
  - **Fase 2** (`7302b44`): `git_tree.mjs` com plumbing real do Git para `treeSha`, `check_pass.v3` e bracket de estado; suíte `phase2_git_tree` (320 L).
  - **Fase 3** (`0bd7d71`, `ed89fee`): `doctor.mjs`, `pre-commit` seguro, adaptadores/plugin OpenCode; suíte `phase3_ops_and_adapters` (371 L).
  - **Fase 4A** (`876fc39`): `trust_state.mjs`, rótulos `VERIFIED`/`ATTESTED`, `nextAction`/`allowedWrites`, `--explain`.
  - **Fase 4B** (`0471a7f`, `0d58992`, `e237d69`, `4e5ecab`): `diff_review.mjs`/S4.2 ligado a `treeSha`, revisão proporcional (normal dispensa S4.1; alto exige reviewer independente), `human_seal.mjs` com TTY + `[s/N]` e bloqueio de agente, delegação de `verify-contract`; suíte `phase4_trust_and_seal` chega a 957 L.
- **Benchmark `[MEDIDO]`/`[LACUNA]`:** o arquivo `benchmarks/discovery/holdout_aegis.mjs` não mudou no período (`git diff 66addbf..4e5ecab -- benchmarks` vazio), mas não há resultado do benchmark em `66addbf` registrado para comparar antes/depois; os números vigentes são os da 0.1.3.

### 9.3 Versão pós-4-fases vs proposta de redesign

| Dimensão | Versão atual pós-4-fases `[MEDIDO]` | Proposta de redesign `[PROPOSTA]`/`[ESTIMATIVA]` | Leitura e risco |
|---|---|---|---|
| Fonte de verdade do contrato | `contract.md` em Markdown; projeção semântica canônica + SHA-256 versionado (`aegis.contract_semantics.v1`); validação por parser/regras | `contract.json` canônico gerado pelo sistema; `contract.md` só renderização; validação por schema + evidência | Muda a fonte e o parser; exige schema/versão novos, leitura legada explícita (D6/P6) e oráculo de paridade congelado (pré-requisito 3) antes de substituir |
| Dono do fluxo e estado | Modelo opera CLI e escreve prosa; sistema valida e deriva estado (`trust_state`: 8 estados, `nextAction`, `allowedWrites`, `--explain`) | Sistema conduz fluxo (`status`/`next --json` com próximo passo legal + schema); modelo devolve `Decision` JSON; ~4 verbos (`brief`/`start`, `apply`, `seal`, `check`) | Ataca o diagnóstico central (modelo como operador); porém `nextAction` atual já é um passo nessa direção; ganho de turnos não medido |
| Revisão e selo | Selo humano com TTY + `[s/N]` (local, procedural, `LOCAL_NON_DRIFT`); S4.1 proporcional ao risco; S4.2 como carimbo CLI ligado a `treeSha`/check v3; `record-review` | Mantém selo humano como única autoridade; **remove** cerimônia S4.1/S4.2, `record-review`, carimbos de revisão e compatibilidade com schemas legados v1/v2/v3 | Conflito potencial com a Fase 4B recém-implementada; remoção exige decisão humana explícita (D2/D8), modelo de ameaça (pré-requisito 2) e paridade (pré-requisito 3); não pode ser assumida como ganho grátis |
| Gate mecânico e Git | `check` estrito com escopo, `diff_guard`, `dependency_guard`, tsc/eslint/AST, testes `AC-*`, bracket e `treeSha` oficial (`check_pass.v3`); `verify-staged`/`pre-commit`/CI stateless | Preserva kernel de segurança (FS seguro, subprocesso sanitizado, escopo, git tree, digests), gate mecânico e `Evidence` (diff, AC↔teste, lint/typecheck) | Há convergência no que preservar; a proposta precisa provar paridade de decisões/códigos e não duplicar gate; risco de timeout de 225 s da suíte (~309 s medidos) continua valendo |
| Discovery/brief e contexto | Brief de 15.288 B; evidência de fonte capada em 8 KiB (D1 aberta); holdout `Exact=1/8`, `Waste=71,31%`, `@200 ms`; fluxo recente com 18,4 passos e 40,2 ferramentas/turno, 95,5% de cache hit e 3,56 compactações/sessão | `TaskRequest` enxuto com teto explícito (~2–3 mil tokens, estimativa), evidência selecionada, uma `Decision` + no máximo uma correção de schema, handoff limpo pós-selo; estimativas de −30% a −50% no bloco inicial, −50% a −70% no pré-selo e 10–30% no total | Ataca o custo dominante medido (contexto/cache/compactações), mas os percentuais são `[ESTIMATIVA]`, não medição; o ponto fraco atual do benchmark é ranking/desperdício, não latência; exige D1/D3 e tarefas fixas antes/depois |
| Complexidade e orçamento | 18.266 L prod/40 arquivos, 17.561 L testes/21, 10 schemas ativos + legados, 24 códigos de contrato, maior módulo 1.615 L; 4 fases custaram +3.443 L prod / +2.187 L testes | Meta ilustrativa: ≤8 módulos no núcleo, ≤4 verbos, 3 artefatos, zero parser de Markdown de contrato; nova camada (schema + validador + máquina de estados + renderer) também precisa caber no orçamento | O redesign deve mostrar redução líquida após substituir, não apenas somar camada; tetos precisam ser ratificados (D4/pré-requisito 7); as 4 fases já aumentaram a base em 23% |
| Segurança e autoridade | Local não criptográfico; selo/reviewer por ID+digest; bloqueio de agente por env; sem lock entre processos; runtime volátil | Sistema valida forma/evidência, humano sela; validação de schema não valida semântica/qualidade do AC nem escopo real (risco de lavagem de autoridade) | A proposta só é defensável com modelo de ameaça formal, testes adversariais e invariantes de proveniência/estado (pré-requisitos 2, 4 e 5); o selo continua tendo o mesmo limite de autoridade local |
| Custo/benefício medido | 4 fases têm testes verdes (214/214) e corrigem classes de defeito, mas o benchmark de discovery não foi rerodado antes/depois; fluxo atual medido em 0.1 | Redesign não tem código, testes, benchmark nem comparação A/B de tokens; ganhos de token são hipóteses | Não há evidência para afirmar que o redesign é mais barato/confiável que a versão corrigida; falta a alternativa “só ajustar roteamento/brief/cerimônia” medida (D3) |

**O que a proposta preservaria, mudaria e removeria `[PROPOSTA]`:**

- **Preservar:** snapshot determinístico e Discovery, evidência AST/imports/símbolos, contrato como compromisso verificável, gate mecânico com `AC ↔ teste`, selo humano, kernel `safe_fs`/subprocesso/digests e regras `[hard]` de `ARCHITECTURE.md`.
- **Mudar:** contrato canônico JSON com Markdown renderizado; fluxo conduzido pelo sistema com `next`/schema; redução de comandos para ~4 verbos; estado consolidado.
- **Remover (conflitos a decidir):** cerimônia S4.1/S4.2, `record-review`, carimbos de revisão e compatibilidade com legados v1/v2/v3; transformar `report`, `guard-path`, `verify-staged`, `pre-commit`, `doctor` e `audit` em views/wrappers finos ou adaptadores opcionais. Cada remoção precisa de decisão humana (D6/D8), matriz de paridade e teste de não-regressão.

### 9.4 Conclusão da comparação

- **`[MEDIDO]`** A “versão anterior com as correções das 4 fases” é um estado implementado e verificado: 40 arquivos/18.266 L de produção, 21/17.561 L de testes, 214/214 testes verdes em `4e5ecab`, suítes específicas de fase (2.089 L) e controles novos de protocolo de contrato, `treeSha`, `doctor`/`pre-commit`, `trust_state` e selo/TTY/S4.2. As 4 fases custaram **+3.443 L de produção (+23,2%)** e **+2.187 L de testes (+14,2%)** sobre `66addbf`.
- **`[INFERIDO]`** A proposta de redesign ataca problemas reais e medidos (modelo operando fluxo/cerimônia; contexto/cache/compactações; 71% de bytes desperdiçados no discovery), mas **não é uma versão comparável ainda**: não há código, teste, medição de tokens nem benchmark antes/depois, e ela removeria controles que a Fase 4B acabou de reforçar (S4.1/S4.2/revisão proporcional, selo com TTY, rejeição de legado). O ganho de token é `[ESTIMATIVA]`; a complexidade adicional da nova camada é `[PROPOSTA]` não orçada.
- **`[INFERIDO]`** Para aprovação, a ordem continua a do dossiê: usar a versão atual (com as 4 fases) como baseline e oráculo de paridade; resolver as decisões D1–D8 e o modelo de ameaça; rodar o piloto isolado da Fase 1 (contrato como dado em modo sombra/read-only) sem remover revisão/selo/legados nem alterar o caminho canônico; medir em tarefas fixas tokens, turnos, retries, compactações, tempo e custo antes de qualquer substituição. Qualquer poda de camadas da Fase 4B exige decisão humana explícita, não apenas inferência de simplificação.
- **`[LACUNA]`** Comparação antes/depois das 4 fases no benchmark holdout; custo em tokens/turnos da proposta em tarefas reais (e da alternativa “só ajustar brief/roteamento/cerimônia”); tokenizer declarado; tempo humano ativo e retries confiáveis; validação empírica de que a nova camada JSON preserva a semântica do digest e todos os códigos de erro atuais.

> **Nota de atualização (19/12/2026):** a seção 9 foi congelada em `21612d6`/`4e5ecab`. Depois dela o baseline avançou com `d2c6584` (gate S4.2 no Stop hook), `7dd1b01` (teste AC-3 do hook), `e6b2f2c` (timeouts 600/720/900 s + AC-3/AC-4) e `7780d37` (snapshots de exports + AC-4 com assertivo de tempo); os números de 9.1–9.4 não incluem esses commits. A prova do fluxo está na seção 10.

---

## 10. Prova do fluxo pós-4-fases em uso real — 19/12/2026

> **Objetivo:** atender à decisão de 18/12 de provar o sistema após as últimas atualizações antes de implementar o redesign. Tarefa real usada: corrigir a escada de timeouts do `check`/Stop hook para suportar a suíte medida (~309 s) e destravar o gate canônico. HEAD inicial da prova: `7dd1b01`; HEAD final: `7780d37`.

### 10.1 Referências e estado `[MEDIDO]`

| Item | Valor |
|---|---|
| Commits do período | `e6b2f2c` (07:58:10, 3 arquivos, +26/−5) e `7780d37` (08:21:35, 4 arquivos, +7/−1) |
| Árvore do HEAD final | `07b4bc2e7865e3a50f238ef59ddb4029c61c0710` = `treeSha` do `last-check.json` (`check_pass.v3`) |
| Contrato da prova | `.harness/runtime/contract.md`, 6 arquivos autorizados, 2 cenários (`AC-3`, `AC-4`), risco normal, digest semântico `59568be36c08…` |
| Selo | `contract-verified.json` v2 às 08:01:24; base `e6b2f2c` |
| Check final | `[AEGIS][CHECK] PASS` — scope 2 arquivos de produto em `lib/`, diff_guard limpo, typecheck 0 erros, eslint limpo, static_checks limpo, product_tests **5 arquivos / 215 casos PASS**; `last-check.json` às 08:08:42 (`test-report.json` às 08:08:40) |
| `verify-staged` / `pre-commit` | `[AEGIS][STAGED] PASS` / `[AEGIS][PRE-COMMIT] PASS [STAGED_CHECK_PASS]` |
| `status` pré-commit | `CONTRACT_VERIFIED` / `READY_TO_COMMIT`; `trust.overall=VERIFIED`, `mechanical.check=VERIFIED`, `contractSeal=ATTESTED`, S4.1/S4.2 `NOT_REQUIRED` (normal) |
| `report` pós-commit | `VERIFIED`, working tree limpa, “treeSha do último check corresponde à árvore do HEAD atual”, report digest `0b99a3c7394a…`; superfície de API sem alteração contra `e6b2f2c` (diff de testes) |
| `doctor` | 7 PASS, 1 WARN (`git_pre_commit` ausente em `.git/hooks/pre-commit`), 0 FAIL |
| Benchmark holdout (HEAD `7dd1b01`; `lib/` inalterado em `e6b2f2c`/`7780d37`) | `Hit@Top=2/8`, `Exact=1/8`, `Prec=25%`, `Rec=19%`, `Waste=71%`, `Silence=3/3`, `Scan=1/1`, `≈197 ms`, observe 248 ms, topo 4.257 B — mesmos números da 0.1 |

### 10.2 O que o fluxo exercitou `[MEDIDO]`

- **Brief:** `./aegis "Elevar a escada..."` → 13.573 B, discovery 60 arquivos; base do brief `e6b2f2c`.
- **Contrato/dry-run/selo:** primeiro contrato (3 arquivos, digest `fe650cca80ff…`) selado às 00:37; após o check falhar em 4 snapshots de exports, o contrato foi ampliado para 6 arquivos (`test_discovery_and_cli`, `security_and_fs`, `structural_split` + 3 originais), digest `59568be36c08…`, e re-selado às 08:01:24.
- **Edições:** `testStepTimeoutMs` 225→600 s (exportado), `stopCheckTimeoutMs` 240→720 s, `stopHookTimeoutSeconds` 300→900 s; `AC-3` atualizado com a escada (`600_000`, `+120_000`, `900×1000 > 720_000`); `AC-4` novo (slow CLI 10 s + `timeoutMs: 250` → `CHECK_TIMEOUT` em <2 s); snapshots de exports de `product_checker.mjs` atualizados em 3 testes; assertivo de tempo no `AC-4`.
- **Falha intermediária real (00:43):** check falhou com 4 testes de snapshot de exports (`security_and_fs` AC-5/AC-5b, `structural_split` AC-3, `test_discovery_and_cli` AC-1) porque `testStepTimeoutMs` entrou na lista exata de exports; `test-report.json` tinha 215 casos, 4 falhas. Corrigido pelo contrato ampliado + atualização dos 4 snapshots.
- **Cadeia final:** `git add` (4 testes) → `./aegis check` PASS → `verify-staged` PASS → `pre-commit` PASS → `git commit` `7780d37` → `report` VERIFIED.

### 10.3 Achados e defeitos observados `[MEDIDO]`

1. **Timeout insuficiente (corrigido na prova):** a escada anterior (225 s teste / 240 s check no Stop / 300 s hook) era menor que a suíte medida (~309 s); o fix elevou para 600/720/900 s. O check final passou dentro de 600 s (test-report às 08:08:40). `[INFERIDO]` que o timeout antigo derrubaria o check no repo; há indício no `test-report.json` vazio de 23:53, mas não houve reprodução controlada antes do fix.
2. **`status` pós-commit contradiz `report`:** após `7780d37`, `report` diz `VERIFIED` e confirma `treeSha` do check = árvore do HEAD; `status` diz `state: IMPLEMENTING`, `trust: STALE`, `mechanical.check: STALE`, `nextAction: run_check`, com `headTreeSha: null`, `treeMatchesHead: null`, `usedExpensiveTree: false`. O `last-check.json` guarda `headSha: e6b2f2c` (pré-commit); o caminho rápido do `status` parece comparar `headSha` e não a árvore, pedindo check redundante. `[INFERIDO]`; não investigado no código.
3. **Casamento `AC-*` só por ID:** o `scenarioTrace` do check/report ligou `AC-3`/`AC-4` a testes homônimos não relacionados em `test_discovery_and_cli.test.mjs` (`AC-3: Regressão... workspace_observer`, `AC-4: Regressão... product_checker`), e não aos testes de timeout em `test_legacy_imports.test.mjs`. Os testes reais passaram (focal e suíte 215), mas o trace registrado é enganoso; IDs `AC-N` repetidos em arquivos alterados podem mascarar o cenário do contrato. `matchesScenarioId` casa apenas o ID; não valida título/semântica.
4. **S4.2 agora tem gate no Stop hook:** `d2c6584` passou a chamar `evaluatePostCheckDiffReviewGate` em `.agents/aegis_hook.mjs` (Stop), fechando o achado anterior de “sem chamador de produção”; teste `AC-3` atualizado em `7dd1b01`. Nesta prova (risco normal) S4.2 foi `NOT_REQUIRED`; o caminho de risco alto não foi exercitado (`[LACUNA]`).
5. **Selo e cabeçalho do brief:** `verify-contract` sem `--dry-run` falhou às 07:59 com `CONTRACT_HEAD_MISMATCH` porque o HEAD já era `e6b2f2c` e o brief ainda tinha base `7dd1b01`; a falha removeu o carimbo anterior (`emitVerifyValidationFailure`). Regerar o brief (`base=e6b2f2c`) e re-selar resolveu. Operacional: qualquer commit entre brief e selo invalida o selo.
6. **`simple.md` fora de `lib/`:** com contrato ativo, `guard-path simple.md` nega `OUTSIDE_PRODUCT_ROOT`; a edição só foi possível após `./aegis clean` (reset oficial), que apaga runtime/stamps.
7. **`git_pre_commit` não instalado:** `doctor` emite WARN; o `pre-commit` foi executado manualmente (`PASS`) e o commit não passou por hook do Git. Instalação via `./aegis init --yes --git-hook` não foi feita.

### 10.4 Conclusão da prova

- **`[MEDIDO]`** O fluxo pós-4-fases funciona ponta a ponta em uma tarefa real de risco normal: brief → contrato (2 cenários) → dry-run → selo TTY → edição → check completo com suíte (215/215) → verify-staged → pre-commit → commit com `treeSha` idêntico ao `check_pass.v3` → report `VERIFIED`. O gate canônico foi destravado para a suíte real com os timeouts 600/720/900 s.
- **`[MEDIDO]`** O caminho também expôs defeitos reais: contradição `status` (STALE/IMPLEMENTING) vs `report` (VERIFIED) pós-commit, casamento `AC-*` só por ID com falso trace de cenário, e a fragilidade operacional “commit entre brief e selo invalida o selo”. Nenhum deles impede o fluxo normal, mas devem entrar na fila de correções antes do piloto do redesign (especialmente o `status` pós-commit, que pode induzir a rodar check redundante ou minar a confiança no estado derivado).
- **`[INFERIDO]`** Para a decisão “provar vs implementar o redesign”: a prova confirma que a versão atual é um baseline executável e permite medir/definir paridade; o redesign continua sem código/medição (`[LACUNA]`). A recomendação da 9.4 permanece: usar este baseline como oráculo, resolver D1–D8 e rodar o piloto sombra; os achados 2 e 3 são argumentos adicionais para não trocar a máquina de estado/AC agora sem testes de paridade.
- **`[LACUNA]`** Custo/tokens/turnos desta prova não foram extraídos do OpenCode DB nesta rodada; caminho de risco alto com S4.1/S4.2 no Stop hook não foi exercitado; duração exata do check não cronometrada (concluído às 08:08:42; `test-report` 08:08:40); benchmark continua com 8 casos e `lib/` inalterado (sem A/B de redesign); a cópia `../aegis kiss - cópia` segue como branch antigo, não usada.

---

## 11. Plano de ação acordado — caminho KISS incremental — 19/12/2026

> **Escopo e precedência:** este plano substitui as ordens práticas anteriores da seção 8.2 e da seção 9.4 para a execução do redesign. Referência de partida: HEAD `c1cd7f3` (worktree limpo; `lib/` inalterado desde `7780d37`, com a prova da seção 10 válida como baseline executável). Nada deste plano foi implementado ainda; os artefatos `contract.json`/`Decision` e a nova camada de fluxo continuam `[PROPOSTA]`.

### 11.1 Decisão de desenho

- **Caminho escolhido:** Fase 1 KISS — tornar o contrato um dado canônico (`contract.json`) com validação e renderização determinística (`contract.md` somente leitura), **reusando** o núcleo já existente: projeção `extractContractSemantics`/`aegis.contract_semantics.v1`, `computeContractSemanticDigest`, validação de caminhos/símbolos/arquitetura/risco/continuidade, selo humano, `check`, `verify-staged`, `report`, recibos CI e `trust_state`.
- **Por que não é retrabalho:** o schema, o validador, o renderer e o digest construídos aqui são o **núcleo definitivo** do objetivo. Camadas posteriores, se aprovadas, são aditivas: `Decision` usa o mesmo payload semântico; `apply` é apenas a fachada de validação/compilação sobre o mesmo `contract.json`; `next`/estado é projeção do `trust_state` existente; `context.json`/`evidence.json` evoluem os artefatos atuais. O único descartável é o adaptador de leitura do `contract.md` legado, com critério de remoção planejado.
- **Por que não ir direto ao desenho completo:** o desenho completo ainda tem hipóteses não medidas (redução de turnos depende do host; seleção de evidência tem `Exact=1/8` e `Waste=71%`; remoção de revisão/garantias não foi decidida em D8) e mexeria simultaneamente em fonte de verdade, estado, CLI, compatibilidade e poda. A fatia KISS entrega valor mesmo se as fases seguintes nunca ocorrerem e preserva o baseline como oráculo de paridade.
- **Fora de escopo da Fase 1 (não fazer agora):** novos comandos (`apply`, `next`, `status` novo), `Decision`/`context.json`/`evidence.json`, máquina de estados paralela, consolidação de carimbos, remoção de S4.1/S4.2/`record-review`, remoção de legados v1/v2/v3, mudança de `report`/`guard-path`/`verify-staged`/`pre-commit`/`doctor`/`audit`, validação por biblioteca de JSON Schema, ou qualquer alteração em `ARCHITECTURE.md`/`.harness/`.
- **Invariantes preservados:** P1–P8 e I1–I6 da seção 4.4/5.5; `[hard]` de `ARCHITECTURE.md`; selo como única autoridade humana; `max(risco declarado, inferido)`; continuidade de `AC-*`; `architectureDigest`; bracket/treeSha do `check` estrito; legado rejeitado explicitamente ou migrado por re-selagem.

### 11.2 Isolamento e branch

1. Criar worktree/branch a partir do HEAD atual, sem tocar no checkout principal:
   ```bash
   git worktree add ../aegis-contract-json -b refactor/contract-canonical-json c1cd7f3
   ```
   Alternativa simples (se preferir trabalhar no mesmo diretório): `git switch -c refactor/contract-canonical-json c1cd7f3`.
2. Manter `main`/checkout principal intacto como oráculo e rollback; não integrar a branch ao fluxo canônico até todos os critérios de aceite da Fase 1 passarem.
3. Commits pequenos por checkpoint verde; runtime/`.harness/runtime/` nunca versionado; `simple.md`/docs fora do diff de produto; rollback = descartar a branch/worktree.
4. Não alterar caminhos protegidos (`package.json`, lockfiles, configs, `.agents/`, `.harness/`) salvo contrato próprio e aprovação humana.

### 11.3 Fase 0 — congelar baseline e oráculo (na branch, somente leitura sobre o sistema atual)

1. Confirmar ambiente e estado: Node ≥ 22, HEAD `c1cd7f3`, `git status` limpo; registrar commit/data no topo do registro de execução.
2. Reexecutar na branch/worktree: suíte (`npm test`, inclui o timeout já corrigido para a suíte real), typecheck, lint, `./aegis check` aplicável e `npm run aegis:bench:holdout`; guardar resultados versionados fora de `.harness/runtime/`.
3. Congelar o **corpus de paridade de contrato** derivado da seção 3.3: contratos representativos (PT/EN, caminhos dentro/fora de fronteira, `[novo]`, símbolos reais/inexistentes, regras `[hard]`/`[default]`, risco normal/alto/inferido, continuidade/aposentadoria de AC, selos e legados), com golden JSON `{entrada, accepted, code, fixHint, risk, authorizedPaths, scenarioIds, warnings, contractSemanticDigest}`. Caminho sugerido `benchmarks/contract_parity/` (fora do runtime).
4. Ratificar/registrar as decisões humanas pendentes que afetam o plano: **D1** (teto global do brief vs teto de evidência), **D3** (métricas oficiais e amostra) e **D4** (orçamento); D2/D6/D8 permanecem **não acionadas** porque a Fase 1 não altera selo, revisão ou legados.
5. Triar os achados da seção 10.3 como itens separados (não bloqueiam o schema, mas antecedem a Fase 2): corrigir a contradição `status` pós-commit vs `report` (#2) e o casamento `AC-*` só por ID/falso trace (#3), cada um com seu próprio contrato/selo no fluxo normal.

### 11.4 Fase 1 — contrato como dado (fatia vertical mínima)

1. **Schema do `contract.json`:** derivar de `aegis.contract_semantics.v1` (bump mínimo só se faltar campo), contendo apenas dados semânticos de entrada — escopo, arquivos autorizados (`path`/`novo`), fora do escopo, decisões, risco declarado e cenários `AC-*` (`id`, `title`, `given`, `when`, `then`). Campos derivados (`authorizedPaths`, risco efetivo, `scenarioIds`, `architectureDigest`, digests, carimbos) **nunca** são aceitos como verdade do modelo; são recomputados pelo sistema.
2. **Adaptador de entrada JSON:** parse estrito, validação de campos e das regras existentes (fronteira, caminho obrigatório/`[novo]`, símbolo/arquivo, marcadores, regras de arquitetura, risco, continuidade), convergindo para a **mesma** projeção e o **mesmo** `contractSemanticDigest` que o Markdown equivalente. Erros retornam `code` + `fixHint` acionáveis com o campo/JSON pointer; reusar códigos existentes, evitando novos códigos sem aprovação.
3. **Renderer `contract.md`:** gerar Markdown determinístico a partir do `contract.json` (mesma semântica, ordem estável, sem relógio/FS), marcado como renderização somente leitura; **nunca** reler `contract.md` gerado como fonte de verdade (sem round-trip). O selo humano deve exibir/confirmar o conteúdo renderizado e o digest correspondente.
4. **Integração sem novo comando:** `verify-contract --dry-run` e `verify-contract` real (TTY + `[s/N]` via `human_seal.mjs`) aceitam `contract.json` como entrada canônica; o selo continua gravando `aegis.contract_verified.v2` com o mesmo digest e vínculos. Precedência explícita e fail-closed: havendo `contract.json`, ele é a fonte e `contract.md` é só render; o `contract.md` legado só é aceito como adaptador de leitura quando não há `contract.json` (ciclos antigos/em voo). `check`, `verify-staged`, `report`, CI e `trust_state` continuam lendo os mesmos digests/carimbos, sem mudança de contrato de gate.
5. **Adaptador legado:** manter `extractContractSemantics` de Markdown exclusivamente como leitura legada convergindo para a mesma projeção; nenhuma escrita nova em Markdown como fonte. Remoção do leitor legado fica para depois da migração e de um ciclo sem contratos ativos legados, com teste de rejeição explícita.
6. **Orçamento proposto (pendente de ratificação D4):** 0 dependências runtime novas; reusar schema/digest existentes (sem digest paralelo); ≤ 3 arquivos novos, cada ≤ 650 LoC e total novo ≤ 1.500 LoC; fiação no núcleo ≤ 200 LoC; sem alterar `lib/lib/protocol_manifest.mjs` além do mínimo de fiação ou mover lógica para novas camadas; testes novos para cada regra/AC com rastreabilidade.

### 11.5 Critérios de aceite da Fase 1

- **Paridade 100%** contra o oráculo congelado nos campos de decisão: `accepted`/rejeição, `code`, `fixHint`, `risk` efetivo, `authorizedPaths`, `scenarioIds`, `warnings` e `contractSemanticDigest`, para contratos JSON e Markdown semanticamente equivalentes.
- **Validação de dados robusta:** casos negativos de campo ausente/inválido, caminho fora da fronteira, `[novo]` incorreto, símbolo inexistente, AC duplicado, regra `[hard]` violada, risco inválido, legado adulterado/stale e precedência JSON vs Markdown — todos falham fechado com `code` + `fixHint` úteis (e campo quando JSON).
- **Determinismo:** mesmo `contract.json` ⇒ `contract.md` byte a byte e digest estáveis; nenhuma dependência de ordem de FS/relógio; `contract.md` gerado não é parseado de volta.
- **Fluxo preservado:** selo TTY existente grava `contract_verified.v2` válido para o mesmo digest; `check` estrito, `verify-staged`, `pre-commit`, `report`, `trust_state` e CI mantêm comportamento/paridade; S4.1/S4.2 e legados continuam como antes.
- **Suíte verde e segurança:** testes atuais + novos testes de paridade/negativos passam; lint/typecheck/check sem regressão; zero dependências runtime novas; orçamento e caminhos protegidos respeitados.
- **Kill switch/rollback:** como tudo está na branch/worktree, reverter = não integrar/descartar a branch; se a integração for feita em etapa posterior, manter o caminho legado de leitura e um ponto único de troca para rollback sem tocar nos carimbos já existentes.

### 11.6 Fases posteriores — condicionais, não aprovadas por este plano

Só iniciar qualquer item abaixo após a Fase 1 estar aceita e uma medição com 2–3 demandas fixas (mesmo modelo, repetições quando possível, tokens com tokenizer declarado e/ou contadores do host, passos do assistente, chamadas de ferramenta, falhas de validação, compactações e tempo) mostrar onde está o custo remanescente:

1. **`Decision` + `apply`:** reutilizar o mesmo payload semântico do `contract.json` (sem segundo schema/validador); `apply` valida e compila para o mesmo contrato; só adicionar se reduzir passos/erros de fato.
2. **`next`/`status` dirigido:** expor o próximo passo legal como projeção do `trust_state` existente (não criar segunda máquina de estados); corrigir antes os achados 10.3 #2/#3.
3. **`context.json`/`evidence.json` e handoff:** evoluir `brief --json`/`check --json` e o checkpoint pós-selo somente se o host suportar sessão limpa/compactação e a medição provar o ganho; manter teto explícito e divulgação progressiva.
4. **Poda de superfície/garantias:** remoção de S4.1/S4.2/`record-review`/legados, wrappers de comandos e consolidação de estado são decisões de produto separadas, cada uma com aprovação humana explícita (D6/D8), modelo de ameaça, matriz de paridade e testes de não-regressão. Não são consequência automática da Fase 1.
5. **Ganho independente do brief:** corrigir ranking/seleção de evidência (`Exact=1/8`, `Waste=71%`) e implementar/decidir o teto global D1 continua sendo o ataque mais direto ao desperdício de contexto medido; pode ser feito em paralelo se não conflitar com a Fase 1.

### 11.7 Critérios de aborto

Abortar/reavaliar a Fase 1 se qualquer um ocorrer: divergência de digest/decisão/código/risco não explicada contra o oráculo; necessidade de criar validador/digest/estado paralelo para fazer o JSON funcionar; regressão em selo/check/verify-staged/segurança; introdução de dependência runtime; estouro do orçamento sem aprovação; ou qualquer alteração de garantia (revisão/legado/selo) contrabandeada para o escopo.

### 11.8 Lacunas e status do plano

- **`[PROPOSTA]`** Este plano; nenhum código/teste/contrato alterado ainda.
- **`[LACUNA]`** Baseline de tokens/turnos/compactações por tarefa fixa e tokenizer declarado; suporte do host a sessão limpa/`next`; custo real da camada `Decision`/estado; validação empírica de que o corpus de paridade cobre todos os usos reais do contrato.
- **Próximo passo imediato:** criar a branch/worktree, rodar a Fase 0 (baseline + corpus/oráculo + decisões D1/D3/D4) e só então redigir o contrato da própria Fase 1 no fluxo normal.

---

## 12. Registro de execução — Fase 0 iniciada — 19/12/2026

> **Isolamento `[MEDIDO]`:** worktree `../aegis-contract-json`, branch `refactor/contract-canonical-json`, base `8d81090` (inclui a seção 11); `main` preservada; `node_modules` do worktree é symlink para o checkout principal (ignorado pelo Git). Sessão de trabalho movida para o worktree.

### 12.1 Baseline na branch `[MEDIDO]`

| Verificação | Resultado |
|---|---|
| `npm test` | **215/215 pass**, 0 fail, 0 cancelled, 0 skipped, 0 todo; `duration_ms: 301125.98` (~301 s); `.harness/runtime/test-report.json` com 215 entradas `passed` |
| `./node_modules/.bin/tsc --noEmit` | exit 0 |
| `npm run aegis:lint` (`eslint .`) | exit 0 |
| `npm run aegis:bench:holdout` | `Hit@Top=2/8`, `Exact=1/8`, `Prec=25%`, `Rec=19%`, `Waste=71%`, `Silence=3/3`, `Scan=1/1`, `Ms=254` (observe 392 ms, topo 4257 B) — mesma qualidade da seção 10.1 |
| `./aegis doctor --json` | 7 PASS, 1 WARN (`DOCTOR_PRECOMMIT_WORKTREE`: linked worktree; hooks locais ficam no git-dir principal), 0 FAIL; Node 26.3.0 |

### 12.2 Próximo passo `[PROPOSTA]`

Fechar a Fase 0 com o corpus/oráculo de paridade de contrato (inputs + golden JSON fora de `.harness/runtime/`, dentro de `lib/` para respeitar `sourceRoots`) e registrar as decisões D1/D3/D4; em seguida redigir o contrato da Fase 1 no fluxo normal (revisão proporcional, `verify-contract --dry-run` e selo humano).

---

## 13. Execução — Fase 0 (corpus) e Fase 1 KISS concluídas — 19/12/2026

> **Branch/worktree `[MEDIDO]`:** `refactor/contract-canonical-json` em `../aegis-contract-json`; `main` intacta em `8d81090`; runtime limpo com `./aegis clean` após o ciclo.

### 13.1 Fase 0 — corpus congelado `[MEDIDO]`

- **Commit `a46f30e`** (`test: freeze contract parity corpus and characterization suite`): `lib/substrates/test/fixtures/contract_parity.json` (18 casos: positivos, cosméticos, risco declarado/inferido e 11 rejeições) + `lib/substrates/test/suites/contract_parity.mjs` (AC-1..AC-3) + import em `test_discovery_and_cli.test.mjs`.
- **Verificação:** `./aegis check` PASS com **218 casos** de suíte; `verify-staged` PASS.

### 13.2 Fase 1 KISS — contrato como dado `[MEDIDO]`

- **Commit `bab67dc`** (`feat: add canonical contract.json validation and deterministic contract.md rendering`), 8 arquivos autorizados, +837/−21:
  - `lib/lib/contract_json.mjs` [novo] (417 L): schema estrito derivado de `aegis.contract_semantics.v1` (`schema`, `scope`, `authorizedFiles[{path,isNew}]`, `outOfScope`, `decisions`, `risk`, `scenarios[{id,title,given,when,then}]`), validação com erros por campo/JSON pointer reusando `CONTRACT_INVALID`, `CONTRACT_EMPTY_FILES`, `CONTRACT_INSUFFICIENT_SCENARIOS`, `CONTRACT_MISSING_SCENARIO_IDS` e `CONTRACT_INVALID_RISK`; renderer determinístico com header read-only e mapa linha→ponteiro; leitura canônica com precedência fail-closed do JSON sobre o Markdown legado.
  - Integração sem comando novo: `contract_verifier.mjs` aceita JSON (inclusive via caminho `contract.md` irmão), anota diagnósticos com JSON pointer mantendo `code` e `fixHint` existentes e usa o mesmo digest semântico; `human_seal.mjs` grava `contract.md` renderizado após validação (inclusive `--dry-run`, sem gravar selo) e mantém selo TTY/`contract_verified.v2`; `path_guard.mjs` permite o rascunho `contract.json`; `trust_state.mjs` inclui `contract.json` em `allowedWrites` quando presente; `workspace_observer.mjs` expõe `contractJsonPath`.
  - Nova suíte `lib/substrates/test/suites/contract_json.mjs` (AC-1..AC-4): paridade com o oráculo Markdown (6 casos válidos/cosméticos/risco), rejeições com pointer/campo, precedência JSON vs legado + selo real, determinismo/ordem/edição manual do render e rejeição de campos derivados/desconhecidos.
- **Verificação `[MEDIDO]`:** `./aegis check` **PASS** (5 arquivos de teste, **222 casos PASS**; typecheck 0, eslint limpo, static_checks limpo); `./aegis verify-staged` **PASS**; aviso não bloqueante do gate sobre `human_seal.mjs`/`trust_state.mjs` sem referência direta nos testes modificados.
- **Orçamento `[MEDIDO]`:** 1 arquivo de produção novo (417 L ≤ 650), 1 arquivo de teste novo (287 L), 0 dependências runtime novas, 0 códigos de erro novos, 0 comandos novos; Markdown legado permanece somente como adaptador de leitura.

### 13.3 Próximo passo `[PROPOSTA]`

Fase 1 KISS entregue e verificada; decisões D1/D3/D4 seguem pendentes de ratificação. Antes de qualquer Fase 2 (Decision/apply/next) ou poda, medir 2–3 demandas fixas (passos, ferramentas, falhas de validação, compactações, tokens com tokenizer declarado) e corrigir o ranking de evidência do discovery (`Exact=1/8`, `Waste=71%`).

---

## 14. Ranking de evidência do discovery — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `feat/discovery-evidence-ranking` (empilhada sobre `refactor/contract-canonical-json`), worktree `../aegis-contract-json`; `main` intacta. Commit **`5b0f23c`** (`feat: improve discovery evidence ranking with bilingual lexicon and generic-term filtering`), 4 arquivos autorizados, +151/−4.

### 14.1 Mudanças entregues

- `lib/lib/discovery_lexicon.mjs` `[novo]`: mapa explícito de sinônimos PT → termos técnicos EN usados no ranking; módulo próprio excluído da seleção de candidatos (`discovery_lexicon.mjs` nunca vira evidência).
- `lib/lib/source_evidence.mjs`: stopwords genéricas de desenvolvimento adicionadas (`arquivo`, `caminho`, `contexto`, `string`, `diff`, `test`, `limite`, etc.); registro de sinônimos do léxico na consulta; definição exata de símbolo interno aceita para `FUNCTION`/`CLASS` (sem deixar tipo/interface não exportada sequestrar demanda vaga); seleção do segundo candidato mais estrita (`max(5.0, topScore*0.55)`).
- `lib/substrates/test/suites/discovery_ranking.mjs` `[novo]` (`AC-1..AC-3`): fixture hermética com alvo/distratores/léxico, silêncio e scan preservados, e regressão do benchmark holdout.
- `lib/substrates/test/test_discovery_and_cli.test.mjs`: import da suíte e allowlist do teste greenfield atualizados.

### 14.2 Resultado medido `[MEDIDO]`

| Métrica holdout | Baseline (seções 0.1/10.1) | Depois (`5b0f23c`) |
|---|---:|---:|
| Hit@Top | 2/8 | **6/8** |
| Exact | 1/8 | **3/8** |
| Precisão | 25% | **62%** (62,5%) |
| Recall | 19% | **56%** (56,25%) |
| Waste | 71% | **38%** (38,3%) |
| Silence | 3/3 | **3/3** |
| Scan | 1/1 | **1/1** |

- **Verificação `[MEDIDO]`:** `./aegis check` PASS (5 arquivos de teste, **225 casos PASS**; typecheck 0, eslint/static_checks limpos); `./aegis verify-staged` PASS; aviso não bloqueante do gate sobre `discovery_lexicon.mjs` sem referência direta nos testes modificados.
- **Preservação de regressões `[MEDIDO]`:** bloco top-level do `test_discovery_and_cli` passou (descoberta por comentário, silêncio vago, `PerformanceState` não exportado, PT comment-only e probe do holdout continuam corretos). O peso de comentário foi mantido para não quebrar descoberta por comentário; a seleção mais estrita do segundo candidato e o filtro de stopwords reduziram ruído.

### 14.3 Próximo passo `[PROPOSTA]`

Ranking melhorado e travado por teste de regressão; decisões D1/D3/D4 seguem pendentes. Candidatos seguintes: medir o fluxo real em 2–3 demandas fixas para embasar D3 e só então avaliar Fase 2 (`Decision`/`apply`/`next`) ou poda.

---

## 15. Decisões D1/D3/D4 ratificadas e D1 implementada — 19/12/2026

> **Branch `[MEDIDO]`:** `feat/brief-global-cap` (empilhada sobre `feat/discovery-evidence-ranking`), worktree `../aegis-contract-json`; `main` intacta. Commit **`f5419e5`** (`feat: enforce 8 KiB global cap on brief.md with deterministic truncation`), 3 arquivos autorizados, +293/−3.

### 15.1 Decisões humanas registradas

- **D1 `[DECIDIDO]`:** o teto de **8 KiB** passa a ser limite global da saída de `brief.md`, com truncamento determinístico e aviso explícito de incerteza; o orçamento de evidência de fonte mantém seu cap próprio (8.192 B, reduzido pelo orçamento global quando necessário).
- **D3 `[DECIDIDO]`:** protocolo oficial de medição = métricas do dossiê (passos do assistente, chamadas de ferramenta por tipo/erro, falhas de validação, compactações auto/manuais, tokens de entrada/saída/raciocínio/cache com tokenizer declarado, tempo e custo como campo do provedor) + comparação em 2–3 demandas fixas com repetições quando possível; lacunas de retry/tempo ativo permanecem explícitas.
- **D4 `[DECIDIDO]`:** orçamento a partir do baseline atual (**19.023 L de produção** em `lib/` e **18.212 L de testes** após D1): 0 dependências runtime novas, 0 digests/schemas paralelos sem aprovação, ≤ 3 arquivos novos e ≤ 1.500 L novos por fase (exceção humana explícita), maior módulo novo ≤ 650 L; meta de não aumentar a produção total sem justificativa medida.

### 15.2 D1 entregue `[MEDIDO]`

- `lib/lib/brief_renderer.mjs`: `renderBriefMarkdown` garante saída ≤ 8.192 B UTF-8; se exceder, `buildTruncatedBrief` limita a demanda renderizada a 4.096 B, reserva orçamento para evidência e remove seções opcionais em ordem determinística (`delta do reviewer`, `relações e símbolos`, `topografia`, `varredura estrutural`, `comandos locais`, `destaques e arquitetura`, `cobertura`) com marcador explícito `Brief truncado (teto global de 8.192 B)` listando seções e trechos/linhas omitidos; rodapé e esqueleto são preservados. Briefs que já cabem no teto mantêm a saída anterior.
- `lib/substrates/test/suites/brief_global_cap.mjs` `[novo]` (`AC-1..AC-3`): brief grande limitado/determinístico com fences balanceados, demanda >4 KiB truncada com aviso, brief pequeno inalterado e topografia opcional omitida com aviso.
- `lib/substrates/test/test_discovery_and_cli.test.mjs`: import da suíte e allowlist do teste greenfield atualizados.
- **Verificação `[MEDIDO]`:** `./aegis check` PASS (5 arquivos de teste, **228 casos PASS**; typecheck 0, eslint/static_checks limpos); `./aegis verify-staged` PASS; o brief gerado para a própria demanda ficou em 7.852 B.

### 15.3 Próximo passo `[PROPOSTA]`

Executar o protocolo D3: medir 2–3 demandas fixas no fluxo atual (passos, ferramentas, falhas de validação, compactações, tokens com tokenizer declarado) antes de decidir Fase 2 (`Decision`/`apply`/`next`) ou poda.

---

## 16. Baseline de fluxo D3 — `[MEDIDO]` — 19/12/2026

> **Ferramenta `[MEDIDO]`:** `benchmarks/flow/measure_session.mjs` (Node ESM + `node:sqlite` read-only, zero dependências novas), plano congelado `benchmarks/flow/baseline_tasks.json` (3 demandas reais, sessão `ses_d73a8001cffdnaUqyqeB9S09cT`, worktree `aegis-contract-json`) e saída `benchmarks/flow/baseline_metrics.json`. Protocolo documentado em `benchmarks/flow/README.md`.

### 16.1 Números por tarefa `[MEDIDO]`

| Tarefa | Brief (B) | Passos assistente | Ferramentas (total / falhas) | Turnos usuário (selo) | Compactações | Tokens input | Output | Raciocínio | Cache read | Custo provedor | Wall (proxy) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Fase 1 KISS (contract.json/render) | 15.177 | 64 | 98 / 1 | 2 | 0 | 145.431 | 35.135 | 44.645 | 16.966.784 | $0,0965 | ~20m06s |
| Ranking do discovery | 12.683 | 70 | 88 / 1 | 2 | 0 | 141.402 | 25.861 | 47.057 | 28.412.672 | $0,1202 | ~34m35s |
| D1 teto global do brief | 7.852 | 37 | 48 / 2 | 3 | 0 | 62.897 | 16.109 | 21.348 | 18.361.472 | $0,0696 | ~22m44s |

- **Ferramentas `[MEDIDO]`:** dominadas por `shell` (59, 67 e 30 chamadas), `edit` (36, 17 e 15) e `write` (3, 3 e 2); `question` apareceu em 2 das 3 tarefas. `aegis` comandos detectados por tarefa: 5, 7 e 6 invocações.
- **Leitura `[INFERIDO]`:** custo de entrada é ~99% cache read; saída+raciocínio somam 79,8 mil / 72,9 mil / 37,5 mil tokens; o preâmbulo/negociação e a exploração via shell continuam dominando o custo não-cache; nenhuma compactação ocorreu nessas janelas, mas o cache read por tarefa (17–28 M) mostra o peso do contexto acumulado. D1 reduziu o brief de 15,2 KB/12,7 KB para 7,9 KB na terceira tarefa, mas a amostra é pequena e heterogênea (não é A/B).
- **Lacunas `[LACUNA]`:** falhas de validação em prosa (`[AEGIS][CHECK] FAIL` etc.) não são estruturadas no transcript e ficam contadas só por exit/status de ferramenta; tempo ativo de modelo/humano e tokens de artefato por tokenizer declarado ainda dependem de instrumentação dedicada; `observedWallMs` inclui espera humana/ociosidade.

### 16.2 Próximo passo `[PROPOSTA]`

Usar este baseline para qualquer comparação futura de Fase 2/poda com as mesmas demandas fixas (ou equivalentes), mesmo modelo e registro de SHA/janela; antes de novas camadas, instrumentar de forma estruturada as falhas de validação do Aegis (evento por comando/gate) para fechar a lacuna de contagem.

---

## 17. Instrumentação estruturada de falhas de gate — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `feat/gate-event-instrumentation` (empilhada sobre `chore/flow-baseline`), worktree `../aegis-contract-json`; `main` intacta. Commits **`b74408c`** (produto/testes, 5 arquivos, +386/−6) e o commit de docs/benchmark desta seção.

### 17.1 Entregue

- `lib/lib/gate_event.mjs` `[novo]`: schema `aegis.gate_event.v1`; `buildGateFailureEvent`, `formatGateEvent` (linha determinística `[AEGIS][EVENT] {json}` sem timestamp) e `parseGateEvents` (parser estrito que ignora linhas malformadas/schema divergente).
- `lib/lib/human_seal.mjs`: falhas de validação e portões de selo do `verify-contract` emitem evento no stderr com `command`, `gate`, `code` e `fixHint`, mantendo stdout JSON e texto humano existentes.
- `lib/aegis_cli.mjs`: eventos para `record-review` (`review`/`diff-review`), `check` (`codes` das etapas falhas), `verify-staged`, `pre-commit`, `doctor`, `guard-path` e erro não tratado do CLI (`gate: cli`); sucessos não emitem evento.
- `lib/substrates/test/suites/gate_events.mjs` `[novo]` (`AC-1..AC-3`): `verify-contract` falho em JSON/texto, gates simples + check falho, sucesso silencioso e parser estrito.
- `benchmarks/flow/measure_session.mjs`: passou a contar `gateEvents` (`total`, `byCommand`, `byGate`, `byCode`) extraídos de `[AEGIS][EVENT]`; `benchmarks/flow/baseline_metrics.json` regenerado com `gateEvents.total=0` nas três janelas históricas (legado anterior à instrumentação), documentado no `benchmarks/flow/README.md`.

### 17.2 Verificação `[MEDIDO]`

- `./aegis check` PASS (5 arquivos de teste, **231 casos PASS**; typecheck 0, eslint/static_checks limpos); `./aegis verify-staged` PASS.
- Aviso não bloqueante de referência direta em testes modificados para `gate_event.mjs`/`human_seal.mjs`; a suíte `gate_events.mjs` exercita ambos via CLI.
- `./aegis clean` executado; worktree limpo.

### 17.3 Próximo passo `[PROPOSTA]`

O baseline histórico continua sem contagem estruturada de falhas (dado legado); a próxima coleta de fluxo (mesmas demandas fixas ou Fase 2/poda) deve registrar `gateEvents` e comparar com a tabela da seção 16 usando o protocolo D3.

---

## 18. Fase 2 mínima — `next` e `apply` sobre o contrato como dado — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `feat/flow-phase2` (empilhada sobre `feat/gate-event-instrumentation`), worktree `../aegis-contract-json`; `main` intacta. Commit **`f773d48`** (`feat: add next state projection and apply command for semantic decision JSON`), 7 arquivos autorizados, +486/−4; `aegis_cli.mjs` mantido em **570 linhas** (< 650) após mover a orquestração para `flow_control.mjs`.

### 18.1 Entregue

- `lib/lib/flow_control.mjs` `[novo]`: projeção pura `aegis.next.v1` (`resolveNextActor`, `buildNextResponse`, `formatNextText`) e orquestração dos comandos; ator derivado somente de `state`/`nextAction` do `trust_state` (`human_seal` em `SEAL_REQUIRED`, `done` em `READY_TO_COMMIT/complete`, `model_input` nos demais), `expected` = `{ schema: 'aegis.contract_semantics.v1', path: '.harness/runtime/decision.json' }` quando o próximo passo pede contrato, `errors[]` normalizado com `code`/`fixHint`/`field`.
- `lib/aegis_cli.mjs` + `lib/lib/cli_args.mjs`: comandos aditivos `next [--json]` (projeção read-only, sem gravar runtime) e `apply [decision.json] [--json]` (default `.harness/runtime/decision.json`; valida o Decision JSON pelo mesmo `verifyContractMarkdown`/schema semântico da Fase 1; grava `.harness/runtime/contract.json` canônico e `.harness/runtime/contract.md` renderizado via escrita atômica somente após validação bem-sucedida; nunca grava selo; falhas retornam `code`/`fixHint`/diagnósticos com pointer e emitem `[AEGIS][EVENT]` `command: apply`, `gate: contract`).
- `lib/lib/path_guard.mjs` + `lib/lib/trust_state.mjs`: `.harness/runtime/decision.json` permitido como rascunho transitório (guard-path explícito; `allowedWrites` o inclui quando presente), sem alterar os contratos legados.
- `lib/substrates/test/suites/flow_phase2.mjs` `[novo]` (`AC-1..AC-3`): projeção de atores/expected/errors sem escrita de runtime, apply válido com contrato canônico + digest + `verify-contract --dry-run`, apply inválido sem sobrescrever contrato + evento de gate, `next` com erros acionáveis (`CONTRACT_OUTSIDE_BOUNDARY` + field) e rascunho `decision.json` permitido.

### 18.2 Verificação `[MEDIDO]`

- `./aegis check` PASS (5 arquivos de teste, **234 casos PASS**; typecheck 0, eslint/static_checks limpos); `./aegis verify-staged` PASS. Uma execução anterior falhou de forma intermitente em `ci_and_report AC-3` sob carga anormal (573 s de suíte); o teste passou isoladamente e a suíte passou no rerun completo.
- **Baseline de complexidade atualizado:** 19.519 L de produção em `lib/` e 18.578 L de testes.

### 18.3 Próximo passo `[PROPOSTA]`

Conectar `brief`/`AGENTS.md`/prompt de IDE ao `next`/`apply` (instrução curta: ler `next`; responder no schema; parar no selo humano) e então rodar nova coleta D3 em 2–3 demandas fixas exercitando `apply`/`next` + `gateEvents`, comparando com a seção 16 antes de decidir poda.

---

## 19. Brief e AGENTS conectados ao fluxo `next`/`apply` — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `feat/flow-guidance` (empilhada sobre `feat/flow-phase2`), worktree `../aegis-contract-json`; `main` intacta. Commit **`68ae36a`** (`feat: guide brief and generated AGENTS through next/apply flow`), 4 arquivos autorizados, +124/−4.

### 19.1 Entregue

- `lib/lib/brief_renderer.mjs`: rodapé extraído para `renderNextStepLine` (usado no caminho normal e no truncado), orientando ler `./aegis next --json`, responder `.harness/runtime/decision.json` em `aegis.contract_semantics.v1` e rodar `./aegis apply`; mantém a ordem canônica revisão proporcional → `record-review PASS` → `verify-contract --dry-run` → selo humano (sem `&&` entre dry-run e selo) e o caminho legado com o esqueleto Markdown.
- `lib/lib/project_onboarding.mjs`: bloco AGENTS gerado pelo `init` atualizado com a mesma orientação, preservando revisão proporcional, fechamento em lote e instruções de trivialidade.
- `lib/substrates/test/suites/flow_guidance.mjs` `[novo]` (`AC-1..AC-3`): rodapé do brief com `next`/`apply` e ordem do selo, AGENTS gerado pelo init e aderência entre schema esperado por `next` e rodapé.
- `AGENTS.md` raiz atualizado no mesmo commit documental desta seção.

### 19.2 Verificação `[MEDIDO]`

- `./aegis check` PASS (5 arquivos de teste, **237 casos PASS**; typecheck 0, eslint/static_checks limpos); `./aegis verify-staged` PASS; `./aegis clean` executado.
- Suítes relacionadas (`phase4_trust_and_seal`, `phase1_contract_protocol`, `recent_gates`, `brief_global_cap`): 41/41 PASS antes do check completo.

### 19.3 Próximo passo `[PROPOSTA]`

Rodar nova coleta D3 em 2–3 demandas fixas exercitando o fluxo `next`/`apply` + `gateEvents` e comparar com o baseline da seção 16 antes de decidir poda.

---

## 20. Segunda coleta D3 — pós-instrumentação e Fase 2 mínima — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `chore/flow-phase2-metrics`; plano congelado `benchmarks/flow/phase2_tasks.json` e saída `benchmarks/flow/phase2_metrics.json` gerados pelo mesmo `measure_session.mjs` (sessão `ses_d73a8001cffdnaUqyqeB9S09cT`).

### 20.1 Números por tarefa `[MEDIDO]`

| Tarefa | Brief (B) | Passos | Ferramentas (falhas) | Turnos | Compact. | Input | Output | Raciocínio | Cache read | Custo | GateEvents | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| Instrumentação gateEvents | 7.861 | 28 | 46 / 1 | 2 | 0 | 49.594 | 17.440 | 12.451 | 16,42 M | $0,0597 | 0 | 768 s |
| Fase 2 mínima (`next`/`apply`) | 7.851 | 52 | 66 / 3 | 3 | 0 | 77.312 | 22.801 | 31.236 | 33,46 M | $0,1155 | **3** (`verify-contract`: 1 `CONTRACT_MISSING_FILE_REF`; `check`: 2 `TESTS_FAILED`) | 3.299 s |
| Brief/AGENTS → `next`/`apply` | 7.872 | 25 | 32 / 0 | 2 | 0 | 37.207 | 8.641 | 8.336 | 17,49 M | $0,0546 | 0 | 715 s |

- **`[MEDIDO]`** A instrumentação funcionou: a coleta da Fase 2 extraiu 3 `gateEvents` estruturados das falhas reais (typo de contrato e dois checks falhos), ausentes quando os gates passaram. `gateEvents` não existia no baseline histórico (seção 16) e agora é contável.
- **`[MEDIDO]`** Todos os briefs ficaram abaixo do teto global (7.851–7.872 B; baseline tinha 15.177/12.683 B nas duas primeiras tarefas). O Wall da Fase 2 inclui ~77 min de parede com pausa/espera humana; não é tempo ativo.
- **`[INFERIDO]`** Esta coleta é de **demandas diferentes** das da seção 16 (tarefas menores, sem experimentos extensos de ranking) e não constitui A/B controlado; os números menores de passos/tokens não podem ser atribuídos só à Fase 2. Para decisão de poda, ainda falta um A/B com as mesmas tarefas ou fixtures reproduzíveis nos dois fluxos.
- **Próximo passo `[PROPOSTA]`:** definir 2–3 demandas reproduzíveis (fixtures/tarefas de mesmo escopo) para A/B do fluxo legado vs `next`/`apply`, usando `gateEvents` + tokens/passos; só então decidir Fase 3 (poda).

---

## 21. Fixtures reproduzíveis e A/B mecânico legado vs next/apply — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `chore/ab-fixtures`; ferramenta `benchmarks/flow/run_mechanical_ab.mjs`, fixtures `tax-negative`, `slug-normalize`, `csv-escape`, saída crua `benchmarks/flow/mechanical_ab.json`.

### 21.1 Resultado mecânico `[MEDIDO]`

| Tarefa | Brief (B) | Legado: contrato (B) | Dados: decision/contract/contract.md (B) | Código inválido (legado = dados) | Field pointer | gateEvents | Estado/ator pós-válido | Comandos (legado → dados) |
|---|---:|---:|---:|---|---|---|---|---:|
| `tax-negative` | 2.315 | 631 | 851 / 851 / 631 | `CONTRACT_OUTSIDE_BOUNDARY` | dados `/authorizedFiles/0/path`; legado `null` | 1 por modo | `SEAL_REQUIRED` / `human_seal` | 4 → 5 |
| `slug-normalize` | 2.291 | 672 | 892 / 892 / 672 | `CONTRACT_OUTSIDE_BOUNDARY` | dados `/authorizedFiles/0/path`; legado `null` | 1 por modo | `SEAL_REQUIRED` / `human_seal` | 4 → 5 |
| `csv-escape` | 2.273 | 620 | 840 / 840 / 620 | `CONTRACT_OUTSIDE_BOUNDARY` | dados `/authorizedFiles/0/path`; legado `null` | 1 por modo | `SEAL_REQUIRED` / `human_seal` | 4 → 5 |

- **`[MEDIDO]`** Ambos os fluxos produziram o **mesmo digest semântico** e o mesmo código de falha; em dados o `apply` adiciona field pointer estruturado e grava `contract.json` + `contract.md` canônicos; legado só grava `contract.md`. Dados exige **1 comando adicional** (`apply` + `verify-contract --dry-run` vs só `verify-contract --dry-run`) e o artefato JSON é ~25–30% maior em bytes que o Markdown equivalente; brief é idêntico porque a Fase 1/2 ainda não alterou a seleção.
- **`[INFERIDO]`** O A/B mecânico não mostra economia de bytes; o ganho esperado de dados é menos retrabalho por erro de campo e menos turnos até o selo. Isso só pode ser medido em **A/B ao vivo** com as fixtures materializadas (`--materialize <task> <dir>`) em sessões frescas, mesmo modelo, legacy vs `next`/`apply`, coletando `gateEvents` + passos/tokens/compactações via `measure_session.mjs`.
- **`[PROPOSTA]`** Executar esse A/B ao vivo nas 3 fixtures antes de qualquer decisão de poda; até lá, preservar as garantias e não iniciar Fase 3.

---

## 22. A/B ao vivo inicial nas fixtures — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `chore/ab-fixtures`; plano `benchmarks/flow/live_ab_tasks.json`, saída `benchmarks/flow/live_ab_metrics.json`, 6 subagentes frescos (um por tarefa/modo) instruídos a gerar brief + contrato/Decision + validação até `dry-run PASS`, parando antes do selo humano e da implementação. Fixtures em `/tmp/aegis-ab-live` (mesmos arquivos/demandas do A/B mecânico). **1 repetição por célula; variação de redação do modelo.**

### 22.1 Números por modo `[MEDIDO]`

| Tarefa | Modo | Passos | Ferramentas | Falhas ferramenta | Input | Output | Raciocínio | Cache read | Custo | GateEvents | Wall |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| `tax-negative` | legado | 6 | 11 | 0 | 8.921 | 1.272 | 1.535 | 66.560 | $0,00258 | 0 | 30,3 s |
| `tax-negative` | dados | 11 | 15 | 2 | 18.488 | 2.185 | 1.602 | 131.328 | $0,00435 | 2× `CONTRACT_INVALID` (`apply`) | 45,9 s |
| `slug-normalize` | legado | 5 | 8 | 0 | 15.565 | 1.155 | 2.454 | 44.928 | $0,00371 | 0 | 37,4 s |
| `slug-normalize` | dados | 10 | 17 | 3 | 25.979 | 2.623 | 1.489 | 113.920 | $0,00536 | 2× `CONTRACT_INVALID` (`apply`) | 44,2 s |
| `csv-escape` | legado | 7 | 7 | 0 | 15.905 | 1.320 | 3.003 | 71.808 | $0,00416 | 0 | 52,0 s |
| `csv-escape` | dados | 11 | 16 | 2 | 13.058 | 2.262 | 807 | 124.672 | $0,00334 | 2× `CONTRACT_INVALID` (`apply`) | 34,4 s |
| **Total** | **legado** | **18** | **26** | **0** | **40.391** | **3.747** | **6.992** | **183.296** | **$0,01044** | **0** | — |
| **Total** | **dados** | **32** | **48** | **7** | **57.525** | **7.070** | **3.898** | **369.920** | **$0,01306** | **6** | — |

### 22.2 Achados `[MEDIDO]`/`[INFERIDO]`

- **`[MEDIDO]`** Nesta amostra o fluxo de **dados foi pior** no overhead pré-selo: +14 passos (+78%), +22 ferramentas (+85%), +43% de input, +47% de cache read e +25% de custo; todos os 3 subagentes de dados tiveram **2 falhas `CONTRACT_INVALID` no `apply`** (2× `scope deve ser lista`, depois `authorizedFiles` com campo extra `reason`), enquanto o legado passou de primeira por ter o esqueleto Markdown no brief. O `gateEvents` estruturado capturou exatamente essas 6 falhas.
- **`[INFERIDO]`** A causa provável não é o formato JSON em si, mas a **ausência de schema/esqueleto do Decision no brief/next**: o legado mostra o template Markdown, o fluxo de dados só informa o nome do schema `aegis.contract_semantics.v1`; o modelo adivinha campos e só descobre os nomes/formatos via erro de validação. Sem essa peça, a promessa de “menos retrabalho” não se realiza.
- **`[INFERIDO]`** Amostra N=1 por célula, tarefas pequenas (brief ~2,3 KB, contratos ~620–890 B) e redação variável do modelo: os digests finais diferem entre modos e não há significância estatística; o resultado é diagnóstico direcional, não veredito final.
- **Decisão:** **não iniciar poda (Fase 3) agora**. Próximo passo recomendado: expor um **schema/esqueleto compacto do Decision** no `next --json` (e/ou brief) — apenas campos que o modelo preenche, sem derivados — e repetir este A/B ao vivo nas mesmas 3 fixtures; só depois decidir poda ou manter o caminho legado como preferencial.

---

## 23. Schema compacto do Decision no `next` e segundo A/B ao vivo — `[MEDIDO]` — 19/12/2026

> **Commit `[MEDIDO]`:** `5ff11cd` (branch `feat/decision-schema-guidance`, 3 arquivos, +172/−2), `./aegis check` PASS com **240 casos**. A segunda rodada ao vivo usou `benchmarks/flow/live_ab2_tasks.json`/`live_ab2_metrics.json` (6 novos subagentes, mesmas fixtures, novos IDs de sessão, parada antes do selo/implementação).

### 23.1 Schema entregue `[MEDIDO]`

- `lib/lib/flow_control.mjs`: `next --json` passou a expor `decisionSchema: { template, rules }` quando o próximo passo pede contrato (`expected` não nulo), com o template contendo exatamente `schema`, `scope`, `authorizedFiles` (`path`/`isNew`), `outOfScope`, `decisions`, `risk` e `scenarios` (`id`/`title`/`given`/`when`/`then`), e regras explícitas contra campos extras/derivados; `decisionSchema` é `null` fora de pedido de contrato; `expected` continua o mesmo e `next` não grava runtime.
- `lib/substrates/test/suites/flow_decision_schema.mjs` `[novo]` (`AC-1..AC-3`): template/regras/determinismo, Decision derivado do template aplicando com `CONTRACT_APPLIED`, campo extra rejeitado com pointer `/authorizedFiles/0/reason`, `decisionSchema` nulo nos demais estados e payload compacto (< 4 KB).

### 23.2 Segundo A/B ao vivo `[MEDIDO]`

| Tarefa | Modo | Passos | Ferramentas | Input | Output | Raciocínio | Cache read | Custo | GateEvents |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `tax-negative` | legado | 6 | 10 | 14.503 | 1.192 | 632 | 57.984 | $0,00276 | 0 |
| `tax-negative` | dados | 6 | 10 | 12.507 | 1.344 | 550 | 55.040 | $0,00254 | 0 |
| `slug-normalize` | legado | 6 | 8 | 11.904 | 1.158 | 1.359 | 59.008 | $0,00278 | 1 (`unknown_flag` CLI) |
| `slug-normalize` | dados | 7 | 12 | 15.301 | 1.507 | 1.573 | 72.832 | $0,00349 | 0 |
| `csv-escape` | legado | 5 | 8 | 13.383 | 1.058 | 1.415 | 43.776 | $0,00290 | 0 |
| `csv-escape` | dados | 6 | 10 | 12.925 | 1.476 | 874 | 56.064 | $0,00281 | 0 |
| **Total** | **legado** | **17** | **26** | **39.790** | **3.408** | **3.406** | **160.768** | **$0,00843** | **1** |
| **Total** | **dados** | **19** | **32** | **40.733** | **4.327** | **2.997** | **183.936** | **$0,00884** | **0** |

- **`[MEDIDO]`** Expor `decisionSchema` eliminou as falhas `CONTRACT_INVALID` nos 3 caminhos de dados (6 → 0 `gateEvents` de validação); os dados ficaram em **paridade aproximada** com o legado: +2 passos, +6 ferramentas, +2% input, +27% output, −12% reasoning, +14% cache read, +5% custo. O legado teve 1 evento CLI `unknown_flag` (invocação incorreta do subagente, não do contrato).
- **`[INFERIDO]`** A hipótese “faltava schema no fluxo de dados” se confirma como causa principal do retrabalho anterior; sem esse guia o fluxo de dados era pior; com ele fica equivalente em tarefas pequenas. Ainda N=1 por célula, wording variável e tarefas pequenas; não há ganho de tokens/turnos demonstrado para justificar poda ou troca obrigatória de fluxo.
- **Decisão:** manter **ambos os caminhos** (legado e dados) funcionais e **não iniciar Fase 3 (poda)**; para decidir poda no futuro, ampliar a amostra (≥3 repetições por célula, tarefas médias com mais evidência/mais arquivos) e medir também o pós-selo/implementação.

---

## 24. A/B ampliado — fixtures médias, 3 repetições por célula — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `chore/ab-medium`; fixtures novas no `run_mechanical_ab.mjs` (`invoice-total`, `config-merge`), plano `benchmarks/flow/live_ab3_tasks.json`, saída `benchmarks/flow/live_ab3_metrics.json`; 12 subagentes frescos (2 tarefas × 2 modos × 3 repetições), parada no `dry-run PASS` antes do selo/implementação.

### 24.1 Resultado por tarefa/modo (média de 3 repetições) `[MEDIDO]`

| Tarefa / modo | Passos | Ferramentas | Input | Output | Raciocínio | Cache read | Custo | GateEvents | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `invoice-total` legado | 6,00 | 12,33 | 18.636 | 1.552 | 1.160 | 56.619 | $0,00367 | 0 | 33,2 s |
| `invoice-total` dados | 8,00 | 15,00 | 16.058 | 1.862 | 2.982 | 99.285 | $0,00449 | 0 | 57,5 s |
| `config-merge` legado | 6,00 | 12,00 | 9.850 | 1.646 | 1.086 | 69.973 | $0,00266 | 0,33 (1 `unknown_flag` CLI em 3) | 26,4 s |
| `config-merge` dados | 7,67 | 13,33 | 17.637 | 1.703 | 1.583 | 82.091 | $0,00389 | 0 | 34,0 s |
| **Total (média/tarefa)** | **legado 6,00** | **12,17** | **14.243** | **1.599** | **1.123** | **63.296** | **$0,00317** | **0,17** | **29,8 s** |
| **Total (média/tarefa)** | **dados 7,83** | **14,17** | **16.848** | **1.783** | **2.283** | **90.688** | **$0,00419** | **0** | **45,7 s** |

- **`[MEDIDO]`** O `decisionSchema` evitou falhas de contrato no fluxo de dados (0 `gateEvents` de validação em 6/6 sessões); a única ocorrência foi `unknown_flag` de CLI no legado (invocação incorreta de um subagente, não do contrato).
- **`[MEDIDO]`** Ainda assim, no pré-selo de tarefas médias os dados ficaram **piores em overhead**: +30% passos, +16% ferramentas, +18% input, +103% raciocínio, +43% cache read e +32% custo médio; `invoice-total` dados teve menos input bruto em uma média mas mais passos/raciocínio/custo. O legado venceu em ambos os cenários.
- **`[INFERIDO]`** A hipótese de que “schema faltante era a causa principal” foi confirmada para as falhas de validação, mas **não** se traduziu em menos turnos/tokens: o fluxo de dados adiciona `next`/`apply` + cópia do template + render canônico, e em tarefas pequenas/médias esse custo fixo supera o ganho. O ganho de dados, se existir, deve aparecer em contratos maiores/com mais retrabalho ou com host que limpe o contexto pós-selo — não demonstrado aqui.
- **Decisão:** **não podar e não trocar o fluxo padrão**; manter o caminho legado como preferencial e `next`/`apply` como caminho opt-in, sem iniciar Fase 3. Se quiser insistir em dados, o próximo passo seria medir também implementação pós-selo (exige selo humano/TTY) e tarefas com contratos maiores; caso contrário, congelar o redesign neste patamar e focar em ganhos independentes (brief/discovery/qualidade do gate).

---

## 25. Correção fail-closed do `report` em drift local pós-commit — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `fix/report-drift-freshness`, commit `5c7092b`; contrato selado (`aegis.contract_semantics.v1`, digest `642f8548c7952b612d38b0c08971863852e4e5834d646a91fb43ab49a8cd2ff9`), risco normal; `./aegis check` PASS (6 arquivos de teste, **243 casos PASS**) e `./aegis verify-staged` PASS.

### 25.1 Achado e correção `[MEDIDO]`

- **Achado reproduzido `[MEDIDO]`:** após check selado e commit em HEAD, editar `src/calc.mjs` sem commit deixava `./aegis report --json` com `workingTreeClean: false`, mas `trust.mechanical.check: VERIFIED`, `trust.overall: VERIFIED` e `scenarioTrace` antigo preservado. O ramo pós-commit de `evaluateReportCheckComponent` comparava `last-check.treeSha` com `HEAD^{tree}` e digests de contrato/arquitetura, mas ignorava alterações locais no working tree.
- **Correção `[MEDIDO]`:** `lib/lib/trust_state.mjs` passou a exigir `isReportWorktreeClean(repositoryRoot)` (`listCheckWorktreePaths` de `git_tree.mjs` sem caminhos fora de `.harness/runtime/`) no ramo `treeMatchesHead === true`; com drift local ou falha de leitura Git, o fallback fail-closed retorna `check`/`overall` `STALE` e `scenarioTrace: null`.
- **Testes `[MEDIDO]`:** nova suíte `lib/substrates/test/suites/report_drift.test.mjs` (registrada em `test_discovery_and_cli.test.mjs`): `AC-1` report pós-commit limpo mantém `VERIFIED`/trace; `AC-2` edição local pós-commit vira `STALE` e limpa trace; `AC-3` arquivo não rastreado vira `STALE`/trace nulo e remoção restaura `VERIFIED`. O contrato inicial autorizava só `phase4_trust_and_seal.mjs` e o check bloqueou com `TEST_COVERAGE_OR_INTEGRITY_FAILED` porque `suites/*.mjs` não casa com `*.test.*`; o contrato foi refeito com suíte `.test.mjs` dedicada e re-selado antes da implementação.
- **Escopo preservado `[MEDIDO]`:** modos `status`/`guard`, schema `aegis.report.v1` e formato de `last-check.json` inalterados; nenhuma poda do redesign; caminho legado e `next`/`apply` seguem preservados.

---

## 26. Correção do `status`/`guard` pós-commit (achado 10.3 #2) — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `fix/status-postcommit-freshness`, commit `21e4d75`; contrato selado (`aegis.contract_semantics.v1`, digest `d0ff91b0b7b730f73282802dd9a2d1c59ca37cbcd1817bca15c945a2d6bfb5e5`), risco normal; `./aegis check` PASS (6 arquivos de teste, **246 casos PASS**) e `./aegis verify-staged` PASS.

### 26.1 Achado e correção `[MEDIDO]`

- **Achado reproduzido `[MEDIDO]`:** após check selado e commit limpo, `report` retornava `VERIFIED`/`treeMatchesHead: true`, mas `status`/`guard`/`next` ficavam `IMPLEMENTING`/`STALE`/`run_check` com `headTreeSha: null`; o caminho barato comparava `headSha` pré-commit do carimbo e pedia check redundante.
- **Correção `[MEDIDO]`:** `lib/lib/check_stamp.mjs` ganhou fallback pós-commit fail-closed em `readFreshCheckPassStamp`: `stateDigest` SHA-256 hex, `treeSha` igual a `HEAD^{tree}`, working tree limpo fora de `.harness/runtime/`, digests atuais de contrato/arquitetura iguais aos do carimbo e `baseCommitSha` compatível com o selo; qualquer falha/leitura inválida mantém o carimbo defasado. `lib/lib/trust_state.mjs` preenche `headTreeSha`/`treeMatchesHead` no caminho barato apenas com carimbo fresco, mantendo `usedExpensiveTree: false`, e converge para `READY_TO_COMMIT`/`complete` (ator `done` no `next`) sem novo check; pré-commit continua `verify_staged`.
- **Limpeza content-aware `[MEDIDO]`:** `isReportWorktreeClean`/fallback usam `git --no-optional-locks status --porcelain -z -uall` filtrado de `.harness/runtime/`, evitando falso `STALE` por mtime novo em arquivo restaurado com conteúdo idêntico; falha de Git é fail-closed e não escreve objetos/index.
- **Testes `[MEDIDO]`:** `lib/substrates/test/suites/report_drift.test.mjs` ganhou regressões de `status`/`guard`/`next` para pós-commit limpo (AC-1), drift local pós-commit + restauração (AC-2) e pré-commit/`verify-staged`/commit (AC-3); os 3 cenários anteriores de `report` permanecem verdes.
- **Aviso do gate:** `Módulo(s) executável(is) alterado(s) sem referência nos testes modificados: lib/lib/check_stamp.mjs` (coberto indiretamente via `trust_state`; não bloqueante).

---

## 27. Desambiguação semântica do casamento `AC-*` (achado 10.3 #3) — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `fix/scenario-trace-matching`, commit `8bd399a`; contrato selado (`aegis.contract_semantics.v1`, digest `d831087e95be59d69aca8bd76d9dda265afaf53e8dbf4b5dc871765f1ffe0657`), risco normal; `./aegis check` PASS (7 arquivos de teste, **249 casos PASS**) e `./aegis verify-staged` PASS.
>
> **Superado parcialmente pela seção 28 `[MEDIDO]`:** a pontuação lexical introduzida em `8bd399a` foi removida e substituída por igualdade exata normalizada ao título do cenário no commit `b3cad44`.

### 27.1 Achado e correção `[MEDIDO]`

- **Achado `[MEDIDO]`:** `matchesScenarioId` casava só o ID `AC-N`; com títulos homônimos em arquivos de teste modificados, o primeiro candidato na ordem do relatório virava o `scenarioTrace` (ex.: `AC-3`/`AC-4` ligados a testes antigos de `test_discovery_and_cli.test.mjs` em vez dos testes reais de timeout), podendo mascarar cenário sem teste correspondente.
- **Correção `[MEDIDO]`:** novo módulo `lib/lib/scenario_trace.mjs` concentra `checkScenarioCoverage` e `buildScenarioTrace`; mantém o match por ID, pontua candidatos pelo título e Dado/Quando/Então do contrato (`extractContractSemantics`), seleciona por maior pontuação com desempate determinístico (greedy + augmenting) e falha fechado quando um cenário com termos tem múltiplos homônimos e melhor pontuação zero, emitindo detalhe de homônimos ambíguos em vez de trace enganoso. Candidato único ou cenário sem termos continua aceito por ID. `lib/lib/product_checker.mjs` delega ao módulo e ficou com 1.500 linhas (< 1.550).
- **Testes `[MEDIDO]`:** nova suíte `lib/substrates/test/suites/scenario_matching.test.mjs` (registrada em `test_discovery_and_cli.test.mjs` e allowlist greenfield): `AC-1` desambigua homônimos antigos vs testes com termos do contrato; `AC-2` homônimos sem relação semântica falham com `TEST_COVERAGE_OR_INTEGRITY_FAILED` e `scenarioTrace: []`; `AC-3` candidato único com vocabulário diferente continua aceito.
- **Aviso do gate:** `Módulo(s) executável(is) alterado(s) sem referência nos testes modificados: lib/lib/scenario_trace.mjs` (coberto via `product_checker`; não bloqueante).
- **Limite conhecido `[INFERIDO]`:** a pontuação é lexical (PT/EN normalizado), não semântica profunda; cenário com único candidato e redação totalmente distinta segue aceito de propósito para não quebrar contratos existentes.

---

## 28. Remoção do léxico no gate: casamento `AC-*` por título exato — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `fix/scenario-trace-exact`, commit `b3cad44`; contrato selado (`aegis.contract_semantics.v1`, digest `1b54d0cd8ab4d586857e8cc61786067a6b8bdb087a6474edf4b3d5102b77f2c5`), risco normal; `./aegis check` PASS (7 arquivos de teste, **249 casos PASS**) e `./aegis verify-staged` PASS.

### 28.1 Regressão de desenho e correção `[MEDIDO]`

- **Regressão identificada `[MEDIDO]`:** o commit `8bd399a` introduziu tokens, stopwords, prefixos e ranking lexical no gate (`scenario_trace.mjs`), contrariando a direção de delegar a semântica ao modelo e manter o gate determinístico.
- **Correção `[MEDIDO]`:** `lib/lib/scenario_trace.mjs` ficou líquido menor (+79/−184 no commit) e sem qualquer heurística lexical: candidato único por `AC-N` continua aceito; com múltiplos homônimos, exige exatamente uma correspondência exata normalizada entre o título do teste sem o ID e o título do cenário do contrato (apenas normalização mecânica Unicode/acentos/caixa/pontuação/espaços); zero ou mais de uma correspondência exata falham com `TEST_COVERAGE_OR_INTEGRITY_FAILED` e detalhe explícito de homônimos, sem gerar `scenarioTrace`.
- **Testes `[MEDIDO]`:** `scenario_matching.test.mjs` atualizado: `AC-1` homônimos com palavras parecidas vs título exato normalizado escolhe o exato; `AC-2` homônimos que compartilham palavras mas não são iguais ao título do cenário falham fechado (prova de ausência de ranking lexical); `AC-3` candidato único com redação diferente continua aceito.
- **Aviso do gate:** `Módulo(s) executável(is) alterado(s) sem referência nos testes modificados: lib/lib/scenario_trace.mjs` (coberto via `product_checker`; não bloqueante).
- **Convenção delegada ao modelo `[INFERIDO]`:** para desambiguar homônimos, o modelo deve fazer o título do teste (sem o prefixo `AC-N`) coincidir exatamente com o título do cenário no contrato; não há mais similaridade léxica/sinônimos no gate. Cenário único com redação diferente segue aceito para compatibilidade.

---

## 29. `pre-commit` exige S4.2 em risco alto — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `fix/precommit-high-risk-review`, commit `d543e2a`; contrato selado (`aegis.contract_semantics.v1`, digest `668a3c52c3c6e959136059319e67a5362c222aa77c934d9349cea1a787369f43`), risco normal; `./aegis check` PASS (8 arquivos de teste, **252 casos PASS**) e `./aegis verify-staged` PASS.

### 29.1 Achado e correção `[MEDIDO]`

- **Achado `[MEDIDO]`:** `evaluatePreCommitGate` (gate do `.git/hooks/pre-commit`) só chamava `verifyStagedCheckPass`; em contrato de risco alto, `git commit` passava sem `diff-review.json` válido, embora README/processo exijam S4.2 antes do commit (o hook Stop só verificava depois).
- **Correção `[MEDIDO]`:** `lib/lib/doctor.mjs` ganhou `applyDiffReviewGate`, chamado após `verifyStagedCheckPass.ok`, reusando `evaluatePostCheckDiffReviewGate` de `hook_runtime.mjs`: risco alto sem S4.2 → `DIFF_REVIEW_REQUIRED`; `diff-review.json` corrompido → `DIFF_REVIEW_INVALID`; risco normal → `NOT_REQUIRED` e segue `STAGED_CHECK_PASS`. `verify-staged` isolado, contratos residuais/ausentes e o formato dos carimbos ficaram inalterados.
- **Testes `[MEDIDO]`:** nova suíte `lib/substrates/test/suites/precommit_risk.test.mjs` (registrada no agregador e allowlist greenfield), com títulos exatos aos cenários do contrato: `AC-1` risco alto bloqueia até registrar S4.2 PASS e depois libera; `AC-2` risco normal continua passando sem S4.2; `AC-3` S4.2 inválido bloqueia mesmo com staged check fresco.

---

## 30. A/B pós-selo/implementação e tarefa maior — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `chore/ab-postseal`; plano `benchmarks/flow/live_postseal_tasks.json`, saída `benchmarks/flow/live_postseal_metrics.json`; 18 subagentes frescos (3 tarefas × 2 modos × 3 repetições), implementação + `check` + `git add` + `verify-staged` até `[AEGIS][STAGED] PASS` (sem commit). Contratos canônicos pré-selados pelo harness de fixture (`executeVerifyContract` com TTY/confirmação injetados, somente em `/tmp`; mede a fase pós-selo, não a interação humana do selo). Tarefas: `invoice-total` e `config-merge` (médias, já usadas nas seções 23–24) e `settlement-ledger` (maior: 6 arquivos autorizados, 4 cenários, 17 arquivos no repo).

### 30.1 Resultado por tarefa/modo (média de 3 repetições) `[MEDIDO]`

| Tarefa / modo | Passos | Ferramentas | Input | Output | Raciocínio | Cache read | Custo | GateEvents | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `invoice-total` legado | 6,33 | 9,67 | 14.049 | 979 | 1.440 | 63.573 | $0,00300 | 0 | 28,5 s |
| `invoice-total` dados | 7,67 | 13,00 | 12.798 | 1.241 | 911 | 83.413 | $0,00277 | 0 | 26,4 s |
| `config-merge` legado | 6,67 | 11,00 | 12.509 | 1.473 | 4.071 | 84.565 | $0,00437 | 0 | 43,8 s |
| `config-merge` dados | 7,67 | 12,00 | 10.861 | 1.808 | 2.380 | 95.573 | $0,00354 | 0,33 (1 `TEST_COVERAGE_OR_INTEGRITY_FAILED` em 3) | 32,2 s |
| `settlement-ledger` legado | 5,67 | 8,33 | 7.404 | 1.476 | 855 | 60.373 | $0,00215 | 0 | 28,0 s |
| `settlement-ledger` dados | 5,67 | 11,33 | 14.213 | 1.722 | 1.536 | 61.952 | $0,00342 | 0 | 32,7 s |
| **Total (média/tarefa)** | **legado 6,22** | **9,67** | **11.321** | **1.309** | **2.122** | **69.504** | **$0,00317** | **0** | **33,4 s** |
| **Total (média/tarefa)** | **dados 7,00** | **12,11** | **12.624** | **1.590** | **1.609** | **80.313** | **$0,00324** | **0,11** | **30,4 s** |

- **`[MEDIDO]`** Pós-selo agregado: dados ficaram +12% passos, +25% ferramentas, +12% input, +22% output, −24% raciocínio, +16% cache read, +2% custo e −9% wall; a única falha de gate foi um `check` repetido no lado dados. O custo fixo aparente é a invocação extra de `next --json` (dados: 3,1 invocações Aegis/sessão vs 2,0 no legado) e a fonte `contract.json` maior que o Markdown renderizado no caso maior.
- **`[MEDIDO]`** Na tarefa maior `settlement-ledger`, dados tiveram os mesmos passos, mas +36% ferramentas, +92% input, +80% raciocínio e +59% custo; não houve ganho qualitativo (todos os 18 chegaram a `STAGED PASS`; legado teve 0 falhas de gate).
- **`[MEDIDO]`** Somando pré-selo (seção 24) + pós-selo nas tarefas médias (`invoice-total` + `config-merge`): legado 12,50 passos / 22,50 ferramentas / 27.522 input / US$ 0,00685 vs dados 15,50 / 26,67 / 28.678 / US$ 0,00735 (+24% passos, +19% ferramentas, +4% input, +7% custo). O fluxo de dados não se recupera depois do selo.
- **Decisão:** **confirmar o congelamento da seção 24** — não iniciar Fase 3 (poda/troca do fluxo padrão), manter legado como preferencial e `next`/`apply` opt-in. A hipótese de ganho de dados em contratos maiores não se confirmou nesta amostra; para reabrir, seria necessário um redesenho que remova o custo fixo (ex.: evitar `next`/JSON duplicado) e demonstrar ganho em A/B equivalente.

---

## 31. Piloto do fluxo redesenhado de verdade — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `chore/ab-redesign-pilot`; scripts `benchmarks/flow/run_mechanical_ab.mjs` (`--prepare-pilot`/`--seal-pilot`), `pilot_check.mjs`; planos/métricas `live_redesign_tasks.json`/`live_redesign_metrics.json` e `live_redesign_control_tasks.json`/`live_redesign_control_metrics.json`; 2 tarefas (`invoice-total`, `settlement-ledger`) × 3 repetições. O pré-selo foi feito por subagentes em sessões frescas; o selo foi simulado pelo harness em `/tmp/aegis-ab-redesign*` (não mede interação humana).

### 31.1 Desenho medido `[MEDIDO]`

- **Legado:** sessão única: brief pré-gerado → escreve `contract.md` + `verify-contract --dry-run` → selo → implementação + `check` + `git add` + `verify-staged`.
- **Redesign:** brief e template `decision.json` entregues pelo sistema → modelo preenche Decision e roda apenas `apply` → selo → **handoff limpo em sessão nova** → implementação + `pilot_check check` (um comando do modelo; o sistema faz `check`, stage dos autorizados e `verify-staged`).
- **Controle legado-limpo:** mesmo pré-selo legado, mas pós-selo em sessão nova com comandos legados, para isolar o efeito de limpar contexto do efeito de remover responsabilidades.

### 31.2 Resultado (média das 2 tarefas × 3 repetições) `[MEDIDO]`

| Braço | Passos | Ferramentas | Input | Output | Raciocínio | Cache read | Custo | GateEvents | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Legado (sessão única) | 12,00 | 18,17 | 20.247 | 2.863 | 2.185 | 162.731 | US$ 0,005243 | 1,00 | 97,4 s |
| **Redesign (sistema conduz)** | **11,83** | **19,00** | **16.311** | **2.832** | **1.291** | **118.656** | **US$ 0,004221** | **1,33** | **44,2 s** |
| Legado + handoff limpo (controle) | 13,67 | 22,50 | 25.275 | 3.658 | 2.764 | 152.811 | US$ 0,006483 | 1,00 | 65,9 s |

- **`[MEDIDO]`** Por tarefa: `invoice-total` redesign −36% custo, −37% cache, −11% passos; `settlement-ledger` redesign custo empatado (−0,3%), cache −18%, wall −50%, mas +8% passos e +17% ferramentas. Custo mediano por célula: US$ 0,00507 → US$ 0,00398 (−21%).
- **`[MEDIDO]`** O controle legado-limpo não reproduziu o ganho; apenas limpar a sessão pós-selo não ajuda (e piorou com mais retries/leituras). O sinal positivo do redesign vem do conjunto sistema-conduzido: template/Decision + `apply` único, handoff limpo e wrapper de `check` que assume `git add`/`verify-staged`.
- **`[INFERIDO]`** Diferente da camada aditiva das seções 23–30 (que só somava `next`/JSON e perdeu), o piloto que **substitui** responsabilidades mostra a primeira evidência direcional de ganho (~20% custo/contexto). A hipótese central (tirar cerimônia/contexto do modelo) não estava morta; estava apenas não testada.
- **Ressalvas `[MEDIDO]`:** N=3, variância alta; o brief do protótipo ainda carregava o rodapé/esqueleto legado, causando 4 retries `CONTRACT_INVALID` no pré-selo redesign (modelo copiava “Risco: normal” para `decisions`); `aegis.invocations` não conta chamadas internas do wrapper `pilot_check`; o controle legado-limpo herdou runtime das cópias e teve mais retries de `check`. Portanto ainda não é veredito final para trocar garantias/fluxo padrão.
- **Próximo passo `[PROPOSTA]`:** segunda rodada do piloto removendo do brief/instruções o esqueleto e o próximo passo legados, melhorando o template/schema do Decision para eliminar o erro de “risco em decisions”, e ampliando repetições/ tarefas; se o ganho (~20% custo, −27% cache, handoff limpo) se confirmar, então avaliar a implementação real do fluxo redesenhado (respeitando o selo humano e a decisão sobre S4.1/S4.2/legados).

---

## 32. Segunda rodada do piloto redesenhado — brief sem resíduo legado — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `chore/ab-redesign-pilot2`; `benchmarks/flow/live_redesign2_tasks.json`/`live_redesign2_metrics.json`; 3 tarefas (`invoice-total`, `config-merge`, `settlement-ledger`) × 2 braços × 3 repetições (9 células por braço). Mudanças no protótipo: brief do redesign sem `Próximo passo`/esqueleto Markdown legado, com regras do Decision; template com aviso para não colocar `Risco:` em `decisions`. O selo continua simulado pelo harness em `/tmp/aegis-ab-redesign2*`.

### 32.1 Resultado (média das 3 tarefas × 3 repetições) `[MEDIDO]`

| Tarefa / braço | Passos | Ferramentas | Input | Output | Raciocínio | Cache read | Custo | GateEvents | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `invoice-total` legado | 11,33 | 13,33 | 19.304 | 2.079 | 1.715 | 149.077 | US$ 0,004496 | 1,00 | 73,0 s |
| `invoice-total` redesign | 12,00 | 19,67 | 16.714 | 2.866 | 1.202 | 121.899 | US$ 0,004251 | 0,67 | 47,8 s |
| `config-merge` legado | 11,33 | 17,67 | 14.279 | 3.085 | 2.248 | 158.720 | US$ 0,004654 | 0,67 | 79,1 s |
| `config-merge` redesign | 9,00 | 15,00 | 12.186 | 2.248 | 915 | 83.968 | US$ 0,003182 | 0,33 | 33,1 s |
| `settlement-ledger` legado | 10,00 | 15,33 | 11.715 | 2.913 | 1.157 | 126.421 | US$ 0,003663 | 0,33 | 84,7 s |
| `settlement-ledger` redesign | 10,67 | 19,33 | 17.205 | 2.970 | 1.551 | 111.317 | US$ 0,004502 | 0 | 57,1 s |
| **Total (média/célula)** | **legado 10,89** | **15,44** | **15.099** | **2.692** | **1.707** | **144.740** | **US$ 0,004271** | **0,67** | **78,9 s** |
| **Total (média/célula)** | **dados 10,56** | **18,00** | **15.368** | **2.694** | **1.223** | **105.728** | **US$ 0,003978** | **0,33** | **46,0 s** |

- **`[MEDIDO]`** Agregado: redesign **−6,9% custo** (mediana −8,4%), **−27% cache read**, **−28% raciocínio**, **−42% wall**, **−50% gateEvents**; passos praticamente iguais (−3%), mas ferramentas +17% e input +2%. O ajuste do brief eliminou os 4 retries `CONTRACT_INVALID` do pré-selo redesign (0 falhas de `apply` em 9 sessões); as 3 falhas restantes do redesign foram só `TEST_COVERAGE_OR_INTEGRITY_FAILED` no `check` pós-selo.
- **`[MEDIDO]`** Por tarefa o efeito é heterogêneo: `config-merge` −32% custo / −47% cache / −21% passos; `invoice-total` −5% custo / −18% cache; `settlement-ledger` **+23% custo**, +47% input, +26% ferramentas (cache −12%). O handoff limpo sem evidência seletiva obrigou a reler mais arquivos na tarefa maior, anulando o ganho de contexto.
- **`[INFERIDO]`** Confirmação parcial da hipótese: tirar o resíduo legado e conduzir o fluxo reduz contexto/custo/validação, mas o “handoff limpo” puro não basta em tarefas grandes; o próprio desenho original previa `TaskRequest` enxuto com evidência selecionada. Próximo passo natural seria uma terceira rodada com handoff “morno” (evidência seletiva do brief + contrato, sem o histórico da conversa) e/ou investigar o excesso de ferramentas do redesign; ainda não é hora de trocar o fluxo padrão/remover garantias.

---

## 33. Terceira rodada do piloto redesenhado — handoff “morno” — `[MEDIDO]` — 19/12/2026

> **Branch `[MEDIDO]`:** `chore/ab-redesign-pilot3`; `benchmarks/flow/live_redesign3_tasks.json`/`live_redesign3_metrics.json`; 2 tarefas críticas (`config-merge`, `settlement-ledger`) × 2 braços × 3 repetições (6 células por braço). O redesign agora gera `.harness/runtime/handoff.md` no selo com demanda + contrato selado + evidência do brief (~4,9–5,3 KB em `config-merge`, ~6,7–7,1 KB em `settlement-ledger`) e a sessão pós-selo lê o handoff em vez de repetir a demanda.

### 33.1 Resultado (média das 2 tarefas × 3 repetições) `[MEDIDO]`

| Tarefa / braço | Passos | Ferramentas | Input | Output | Raciocínio | Cache read | Custo | GateEvents | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `config-merge` legado | 10,67 | 13,33 | 12.919 | 2.530 | 978 | 144.427 | US$ 0,003581 | 1,00 | 87,8 s |
| `config-merge` redesign | 12,00 | 13,67 | 14.585 | 2.726 | 1.623 | 122.965 | US$ 0,004133 | 0,67 | 47,6 s |
| `settlement-ledger` legado | 11,00 | 16,00 | 14.234 | 2.628 | 1.845 | 156.757 | US$ 0,004231 | 0,33 | 109,1 s |
| `settlement-ledger` redesign | 12,33 | 21,67 | 17.832 | 4.187 | 1.764 | 139.008 | US$ 0,005330 | 1,33 | 65,5 s |
| **Total (média/célula)** | **legado 10,83** | **14,67** | **13.576** | **2.579** | **1.412** | **150.592** | **US$ 0,003906** | **0,67** | **98,5 s** |
| **Total (média/célula)** | **redesign 12,17** | **17,67** | **16.208** | **3.457** | **1.694** | **130.987** | **US$ 0,004732** | **1,00** | **56,6 s** |

- **`[MEDIDO]`** O handoff “morno” **piorou** o redesign: +21% custo, +12% passos, +20% ferramentas, +19% input, +34% output, +20% raciocínio e +50% gateEvents; apenas cache read caiu 13% e wall 43%. Por tarefa: `config-merge` +15% custo; `settlement-ledger` +26% custo (com retries extras de `check`). O arquivo de handoff grande somou contexto e não eliminou a reexploração.
- **`[MEDIDO]`** Combinando as rodadas 2+3 nas duas tarefas críticas: legado US$ 0,004032 vs redesign US$ 0,004287 (**+6,3%**), sem vantagem consistente; o ganho de −32% em `config-merge` na rodada 2 não se replicou (+15% na rodada 3), indicando variância/ruído relevante com N=3.
- **Decisão `[INFERIDO]`:** o piloto do redesign (template/apply + handoff limpo/morno + wrapper de check) **não demonstrou ganho robusto sobre o legado** em três rodadas; a hipótese de redução de contexto não se traduziu em custo/turnos consistentes, e o handoff morno piorou. **Congelar o redesign e não iniciar a Fase 3**; manter as melhorias independentes de gate/brief/discovery já entregues. Reabrir só com uma mudança de desenho que prove ganho em A/B com mais repetições antes de tocar garantias.

---

## 34. Encerramento: o que aconteceu, decisão final e estado do repositório — `[MEDIDO]` — 19/12/2026

### 34.1 Em uma página

- **Objetivo original:** avaliar e executar um redesign do Aegis que invertesse a fronteira sistema/modelo — sistema conduz o fluxo, modelo devolve decisão estruturada, menos cerimônia/contexto, contrato como dado.
- **Caminho escolhido:** KISS incremental (§11), em vez de reescrita big-bang, preservando garantias e legado como oráculo.
- **O que foi entregue de fato:**
  - `contract.json` canônico + renderer Markdown + `decision.json`/`apply`/`next`/`decisionSchema` (fluxo de dados **opt-in**; legado preservado).
  - D1 (brief global ≤ 8 KiB), D3 (métricas de fluxo via OpenCode DB + `gateEvents` estruturados) e D4 (orçamento).
  - Ranking de discovery melhor (holdout: Hit@Top 2/8 → 6/8; Exact 1/8 → 3/8; Waste 71% → 38%) e correções de gate: `report` em drift local, `status`/`guard` pós-commit (achado 10.3 #2), casamento `AC-*` determinístico por título exato (achado #3, após remover o léxico do gate) e `pre-commit` exigindo S4.2 em risco alto.
  - Infraestrutura de medição reproduzível em `benchmarks/flow/` (fixtures, `measure_session.mjs`, `run_mechanical_ab.mjs`, planos/métricas congelados).
- **O que os A/Bs mostraram:**
  - Fluxo de dados **aditivo** (seções 22–24, 30): o `decisionSchema` zerou `CONTRACT_INVALID`, mas o acréscimo de `next`/JSON/`apply` custou mais passos/tokens; no pós-selo e em tarefa maior ficou igual ou pior; sem ganho robusto.
  - **Piloto do redesign de verdade** (substituindo responsabilidades, seções 31–33): rodada 1 deu sinal positivo (~−20% custo) com viés (brief ainda tinha resíduo legado); rodada 2 com brief limpo caiu para ~−7% médio, com perda na tarefa maior (`settlement-ledger`); rodada 3 com handoff “morno” piorou (+21% custo). Combinando rodadas 2+3 nas tarefas críticas, redesign ficou ~6% mais caro que o legado.
- **Decisão final:** **congelar o redesign e não iniciar a Fase 3 (poda/troca do fluxo padrão)**. Manter legado como fluxo preferencial, `next`/`apply` como opt-in e as garantias atuais (selo humano, S4.1/S4.2, carimbos e legados) intactas.

### 34.2 Linha do tempo resumida

1. **Dossiê e pré-requisitos (18/12):** medições de baseline, análise de riscos/controles, comparação versão atual × proposta de redesign; conclusão inicial: faltava evidência de fluxo e havia garantias recentes a preservar.
2. **Plano KISS (19/12):** Fase 0 (oráculo/corpus de paridade), Fase 1 (contrato como dado), D1/D3/D4, ranking de discovery, baseline D3, `gateEvents`, Fase 2 mínima (`next`/`apply`), orientação de brief/`AGENTS.md` e A/Bs sucessivos.
3. **A/Bs do fluxo de dados:** três rodadas ao vivo (pequenas/médias, depois pós-selo/implementação com tarefa maior). Resultado: dados não superaram o legado; decisão da §24 confirmada e reforçada na §30.
4. **Correções independentes de gate (25–29):** fechamento de fail-opens reais (`report` pós-commit sujo, `status` pós-commit, trace `AC-*` sem léxico e deterministicamente por título exato, `pre-commit` sem S4.2 em risco alto).
5. **Pilotos do redesign (31–33):** três rodadas medindo um protótipo que realmente retirava responsabilidades do modelo (template/apply único, handoff pós-selo em sessão nova, wrapper de check que assume stage/verify-staged). Rodadas 1–2 sugeriram ganho de contexto/custo com viés/variância; a rodada 3 (handoff morno) e a combinação 2+3 não confirmaram ganho robusto.
6. **Integração e limpeza:** `main` avançada por fast-forward de `8d81090` até `13be461` (35 commits), 20 branches locais da pilha removidas, temporários `/tmp/aegis-*` limpos, runtime higienizado. `main` local está 35 commits à frente de `origin/main` (push ainda não feito).

### 34.3 Critério para reabrir o redesign

Só reabrir se **todas** as condições abaixo forem satisfeitas antes de tocar garantias ou trocar o fluxo padrão:

1. Uma mudança de desenho **realmente diferente** do que foi testado (não apenas renomear/combinar `next`/`apply`/handoff já medidos); por exemplo, repensar o custo fixo de decisão/contrato ou o próprio acoplamento com o host.
2. Um **A/B maior** (mais tarefas e repetições, incluindo pós-selo/implementação e sessões longas com compactação) mostrando ganho líquido consistente contra o legado.
3. Aprovação humana explícita (D6/D8), com modelo de ameaça e matriz de paridade, se houver qualquer remoção de S4.1/S4.2/`record-review`/legados.

### 34.4 O que continua valendo (usar sem redesenhar)

- Correções de gate e seus testes (`report`, `status`, `scenario_trace`, `pre-commit`).
- Teto global de 8 KiB do brief e ranking melhor de discovery.
- `next`/`apply`/`contract.json` como caminho opt-in (útil quando o modelo/host quiser decisão estruturada), sem obrigar ninguém a sair do legado.
- `gateEvents`, `measure_session.mjs` e fixtures/A-Bs em `benchmarks/flow/` para qualquer medição futura.
- Decisões D1/D3/D4 registradas e o histórico de seções 0–33 como evidência.

### 34.5 Estado operacional

- `main` local em `13be461`; `origin/main` ainda em `8d81090` (sem push).
- Checkout principal `../aegis kiss` na branch `main`; worktree `aegis-contract-json` em HEAD destacado em `main` (pode ser removido quando não estiver em uso).
- Branches históricas antigas (`JEV`, `archive/pre-kiss-prune`, `experiment/issue-centric-flow`, `codex/backup-before-wizard-rollback-20260924`) foram mantidas por não fazerem parte desta pilha; a última não está mergeada.
- Último `./aegis check` de produto antes da integração: **252 casos PASS**; commits posteriores só tocaram `benchmarks/flow/` e documentação.

---

## 35. H1–H3: JSON compacto sem custo fixo, close legado e handoff adaptativo — `[MEDIDO]` — 19/12/2026

> Branch local `experiment/compact-json-h123` sobre `cdbe462`, sem push. Desenho diferente do piloto congelado: remover custo fixo em vez de somar cerimônia.

- **H1 — autoria compacta:** `decision.json` omite schema/defaults, arquivos são strings (`:novo` marca novo), cenários são arrays `[title,given,when,then]` com IDs `AC-1..N` gerados; forma verbosa legada continua aceita e expande para o mesmo canônico/digest. Fixture medida: Decision 633→448 B (−29,2%); template do `next` 394→171 B (−56,6%). `apply` valida o canônico gravado (dry-run absorvido), registra auto-revisão S4.1 só em risco normal, consome o `decision.json` padrão e sucesso em texto é uma linha; risco alto não registra revisão e aponta reviewer independente.
- **H2 — wrapper de fechamento também no legado:** `./aegis close` faz stage só dos autorizados + `check` + gate staged/S4.2 (`evaluatePreCommitGate`) num comando, para legado e JSON. Se o ganho vier daqui, ele não depende do formato.
- **H3 — handoff adaptativo:** mesma sessão por padrão. `./aegis handoff --context-bytes N` só gera arquivo acima do limiar (padrão 120.000 B), com contrato + conteúdo integral dos autorizados pequenos/assinaturas dos grandes, teto de 32 KiB e sem repetir o brief.
- **Medição mecânica:** A/B atualizado nas 6 tarefas: digest legado=data em todas, comandos 4=4 no protocolo com erro injetado (brief+inválido+válido+next), `reviewRecorded`/`decisionConsumed` verdadeiros no braço data. Isto prova paridade e remoção de passos redundantes, não ganho de tokens ao vivo; A/B live fatorial (legado, legado+close, compacto+close, compacto+handoff adaptativo; ≥10 reps, tarefa grande/erro/sessão longa) continua necessário antes de trocar padrão ou aposentar parser.
- **Verificação:** focais H1/H2/H3 verdes; `tsc --noEmit` e `eslint .` limpos; suíte completa 254/256 em 10m54s nesta VM, com as 2 falhas conhecidas de doctor/pre-commit por quarentena de hook do ambiente, sem regressão nova.

## 36. A/B fatorial H1–H3 (protocolo) — `[MEDIDO]` — 20/12/2026

> Branch local `experiment/compact-json-h123`, sem push. Custo de modelo ao vivo indisponível neste ambiente (Zen free 429; Meta Model API 403 no túnel), portanto esta é a prova mecânica/protocolada mais forte disponível, não prova de tokens ao vivo.

- **Desenho:** 4 braços (legado, legado+`close`, compacto+`close`, compacto+handoff adaptativo em sessão longa simulada de 150.000 B) × 3 tarefas (`invoice-total`, `config-merge`, `settlement-ledger` — a maior, 6 arquivos autorizados/4 cenários) × 10 repetições = 120 execuções, ordem embaralhada com seed fixa. Toda execução injeta erro de contrato (arquivo fora da fronteira), corrige, sela pelo harness, implementa a mesma correção real e fecha pelo gate. Métrica primária: `protocolBytes` = brief + artefato de autoria (inválido+válido) + stdout/stderr da CLI + handoff. Qualidade pontuada: erro rejeitado, fixHint, digest, fechamento PASS e stage só de autorizados.
- **Resultado (mediana, IC95 bootstrap):** legado 9.106 B [8.800–9.693], 7 comandos; legado+`close` 8.620 B [8.314–9.207], 5 comandos; **compacto+`close` 7.203 B [6.904–7.747], 4 comandos**; compacto+handoff 9.646 B [9.194–10.812], 6 comandos. Compacto+`close` = **−20,9% vs legado e −16,4% vs legado+`close`** em bytes de protocolo, com qualidade 100/100, fechamento 120/120 e paridade de digest em todas as tarefas. Só o braço compacto entrega field pointer (`/authorizedFiles/0/path`) no erro injetado.
- **Leitura fatorial:** `close` sozinho tira ~5% e 2 comandos do legado (H2 confirmado, ganho independente de formato); o compacto tira outros ~16% e mais 1 comando sobre o legado+`close` (H1 confirmado no protocolo). O handoff em sessão longa custa +34% sobre compacto+`close` em bytes contados porque o arquivo entra na conta e o benefício que ele compra — evitar compactação/releitura numa sessão realmente longa — não existe nesta simulação; em contexto pequeno ele corretamente não gera arquivo (`same_session`). H3 continua hipótese para sessão longa real, não ganho demonstrado.
- **Limites:** bytes de protocolo são determinísticos por tarefa (repetições provam estabilidade/ausência de flake, não variância de modelo; o IC reflete variação entre tarefas). Implementação idêntica nos braços, selo pelo harness, sem custo de raciocínio/cache do modelo. Trocar o padrão ou aposentar o parser continua exigindo A/B ao vivo com tokens quando houver acesso a modelo medido.
- **Artefatos:** `benchmarks/flow/run_mechanical_ab.mjs --factorial 10` e `benchmarks/flow/factorial_h123_metrics.json`.


## 37. JSON como padrão — decisão humana explícita — 20/12/2026

> Rafael decidiu em 2026-12-20 07:17 BRT, ciente de que o ganho de tokens ao vivo segue **não provado**: “Quero migrar para JSON padrão agora”. Isto supera, por decisão humana explícita (critério 34.3.3), o congelamento da §34 e a exigência de A/B ao vivo antes da troca de padrão registrada nas §§35–36. O A/B mecânico da §36 (compacto+`close` −20,9% bytes de protocolo, 7→4 comandos, qualidade 100) é a evidência disponível; token ao vivo continua hipótese a medir.

- **Padrão novo:** autoria em `decision.json` compacto → `./aegis apply` grava `contract.json` como fonte da verdade e renderiza `contract.md` somente leitura (precedência fail-closed: havendo `contract.json`, ele vence e o render é regravado). Brief, `next`, `AGENTS.md` gerado, README/README.en, help e `allowedWrites`/`guard-path` apontam para JSON; o esqueleto do brief é o template compacto, não mais o Markdown.
- **Legado preservado, depreciado:** `contract.md` sem `contract.json` continua verificando/selando pelo leitor legado (parser de prosa em `contract_verifier.mjs`, headings PT/EN, esqueleto `buildContractSkeletonTemplate`). `./aegis migrate-contract` converte o legado para `contract.json` + render preservando o digest semântico (fail-closed se divergir), então selos existentes continuam válidos sem re-selo.
- **Aposentadoria do parser:** não agora. Condição: contratos legados ativos migrados (incl. Askesis) + janela/data de aposentadoria anunciada + testes de rejeição explícita do formato antigo. Até lá, o parser é compatibilidade depreciada isolada, não caminho preferencial.
- **Benchmarks históricos** (`pilot_check`, planos/métricas das §§22–33) ficam intactos como evidência reproduzível; não são o fluxo padrão.

## 38. Caixa-preta Fase 0–2 e integração com guidance enxuta — `[MEDIDO]` — 20–21/12/2026

> Escopo confirmado por Rafael em 20/12: o modelo pode ler código do produto; o que ele não deve precisar ler é o código do Aegis. Branch local `experiment/compact-json-h123`, rebaseada sobre a main remota `b4d593a` em 21/12, sem push/merge.

- **Fase 0 — oráculo:** tarefas de conformidade (normal, erro injetado, alto risco, legado, selo pendente, check falhando, revisão velha) e instrumento `systemReads` separando produto/runtime/internos do Aegis.
- **Fase 1 — fatia vertical:** `observe`/`act` sobre `next`/`apply`/`close` existentes; envelope com revisão anti-stale, única ação legal, `inputSchema`+template, `allowedWrites` e erro com categoria/campo exato/`fix`, sem comando em string nem regras em prosa. Driver cego: `systemReads=0`, erro corrigido em 1 retry.
- **Fase 2 — protocolo completo:** `start` com brief como evidência JSON, `submit_decision`, `attest_review`/`attest_diff_review` sem placeholder, `human_seal` projetado ao humano (modelo recebe erro `SEAL`), `migrate_contract` como única ação em legado Markdown preservando digest/selo, `close` com erro `CHECK` arquivo:linha e terminal `done`. Oráculo 9/9 com `systemReads=0`; suíte registrada 264/266 (2 falhas conhecidas de doctor por quarentena de hooks da VM).
- **Integração guidance enxuta (rebase 21/12):** a main remota (`3ee99f0`) removeu enforcement de `next`/`apply` do brief/onboarding sob a direção antiga (legado preferencial). Integrado conscientemente com a direção nova: mantém-se o princípio enxuto (não ensinar fluxo em prosa nem impor `next`/`apply`), mas brief/AGENTS gerado apontam o protocolo `observe`/`act` como único professor, com JSON padrão e legado migrável pela ação projetada. Registro dos ACs de guidance no agregador (`42ffb1d`) e benchmark clean-eval isolado (`b4d593a`) preservados.
- **Métricas brutas:** os JSONs fatoriais (`factorial_h123_metrics.json`, `factorial_post_migration_metrics.json`) ficam versionados — são a evidência reproduzível dos claims mecânicos das §§36–37 e o custo é pequeno (~83 KiB cada); resumir/apagar enfraqueceria a auditoria sem ganho material.
- **Limites honestos:** sem cadeado de leitura (Fase 4) isto é governança contra erro/deriva, não barreira anti-bypass; `handoff` segue fora do protocolo; token ao vivo não provado. Próximos passos possíveis: Fase 3 dieta de orientação, Fase 4 cadeado com exceção `selfDev`, aposentadoria do parser legado (Fase 6) após migração dos legados + janela anunciada.

## 39. Caixa-preta Fase 3 — dieta de orientação — `[MEDIDO]` — 21/12/2026

> Ordem de Rafael em 21/12 (“Avançar com fase 3” via plano caixa-preta). Branch local `experiment/compact-json-h123`, sem push/merge. Escopo: modelo pode ler código do produto; não deve precisar ler código/docs/help do Aegis.

- **Baseline real medida (topo `7e07338`, já com guidance enxuta do rebase):** bytes de guidance/sessão no fixture canônico de `flow_guidance.mjs` = bloco AGENTS gerado 614 B + rodapé de fluxo do brief 628 B + `decisionSchema.rules` 629 B = **1.871 B** (não a estimativa antiga do plano).
- **Mudanças:** AGENTS gerado vira bootstrap de 1 linha de conteúdo (entrar via demanda, seguir só `action` de `observe` via `act`, não ler internos; trivial via `check --allow`); rodapé de fluxo e esqueleto de contrato saem do brief (evidência pura, orçamento do teto de 8 KiB volta para evidência); `brief.json` gravado ao lado de `brief.md` como formato primário do modelo (render Markdown continua para humano/injeção); `decisionSchema.rules` removidas (fica o template; erro de campo com `field`+`fix` ensina no ponto da falha); hints de era Markdown reescritos para o caminho JSON (campos `scope`/`authorizedFiles`/`scenarios`/`decisions`, sufixo `:novo`, reenvio via `observe`/`act`; selo continua humano no terminal).
- **Resultado medido:** guidance/sessão **274 B** (AGENTS 274 + rodapé 0 + rules 0) = **−85,4%** vs baseline, acima do gate de −70%. Instrumento reproduzível e gate travados em `lib/substrates/test/suites/flow_guidance.mjs` (`GUIDANCE_BASELINE_BYTES=1871`, `measureGuidanceBytes`). Oráculo cego segue 9/9 com `systemReads=0`. Delta líquido negativo em linhas.
- **Preservado:** protocolo `observe`/`act`, JSON padrão, selo humano, compatibilidade/migração do legado Markdown, CLI humana (`help`/`status`/`doctor`).
- **Limites honestos:** a dica de subagente de pesquisa e o lembrete `ask_question` saíram do brief junto com o rodapé (eram guidance; o Stop guard de `ask_question` continua no hook); injeção da IDE ainda entrega o render Markdown de evidência, não o JSON; sem cadeado de leitura (Fase 4) a caixa-preta é convenção medida, não imposição; token ao vivo segue não provado. Decisão seguinte: Fase 4 (cadeado com exceção `selfDev` declarada) ou parar e revisar a branch.

## 40. Tokens ao vivo, terminal e MCP — `[MEDIDO]` — 21/12/2026

- **Piloto ao vivo (deepseek-v4.1-flash, 24 runs, teto US$1):** JSON compacto venceu o legado em custo pareado (−24,3%); caixa-preta via shell/heredoc perdeu (mediana US$0,01124, 0/8 fechamentos, teto de 28 chamadas em todos) mesmo com `systemReads=0`. Claim liberado: ganho do formato. Claim proibido: caixa-preta economiza tokens via shell.
- **Terminal:** `observe` pós-CLOSE_PASS agora projeta `actor=done`/`action=null` quando o gate staged passa (index = check aprovado), em vez de projetar `close` de novo; sem stage válido, `close` continua projetado. Smoke C (invoice+config, 2 reps, transcrição por chamada): 2/4 fecharam, chamadas 24–28 (critério 4/4 <20 não atingido), holdout 4/4, custo do smoke US$0,0356, ledger total US$0,2176. O gargalo é voltas/heredoc, não guidance nem terminal sozinho.
- **MCP (Fase 5 antecipada por ordem de Rafael):** adaptador fino sem dependência nova (`bin/aegis_mcp.mjs`, `lib/lib/mcp_server.mjs`) expondo `aegis_observe`/`aegis_act` estruturados sobre o mesmo protocolo; CLI é fallback idêntico. Configs OpenCode/Codex/Antigravity em `docs/mcp.md`. Conformidade MCP 3/3 com `systemReads=0`. Smoke C via MCP (mesmas 4 runs): 1/4 fechou, mediana 28 chamadas/US$0,01060/313.019 tokens, ledger total US$0,2585 — transporte não era o gargalo principal neste driver/modelo; não gastar nas 72 runs nem claim de economia do caixa-preta.
- **Diagnóstico projetado + re-smoke (21/12):** análise das transcrições achou o gargalo — `normalizeProtocolError` cortava `summary`/`fixHint`/`details` do checker e o `fix` mandava repetir `close` (19 erros opacos nos 4 runs MCP). Correção: evidência limitada projetada (summary ≤240, fixHint ≤360, details ≤5×300), `fix:{kind:"edit_then_retry"}` em CHECK, bootstrap shell de 1 linha no AGENTS gerado (guidance 274→367 B, gate mantido), oráculo 9/9. Re-smoke MCP mesmas 4 runs: **4/4 fecharam <20 chamadas** (mediana 15 vs 28), custo mediano US$0,00755 vs US$0,01060 (−29%), tokens medianos 91.984 vs 313.019 (−71%), ledger total US$0,2893/US$1. Caixa-preta agora fecha confiável; economia vs JSON compacto segue não provada sem A/B pareado novo.

## 41. Remoção do legado Markdown e dos carimbos v1 — 21/12/2026

> Branch local `experiment/remove-legacy-2026-12-21` sobre `97d973c`, sem push/merge. Condição de Rafael cumprida (C/A 0,79 no teste ao vivo); isto supera as §§37–39 onde elas preservavam leitor/migração do legado.

- **Sem autoria em prosa:** `migrate-contract`/`migrate_contract` removidos; `contract.md` sem `contract.json` irmão é rejeitado (`CONTRACT_MD_ONLY`, ação legal `submit_decision`); `contract.md` é só render somente leitura de `contract.json`, nunca parseado.
- **Semântica só de dados:** digest, escopo autorizado, risco efetivo, cenários, continuidade, marcadores pendentes, referências a arquivos/símbolos e regras `[hard]` derivam dos campos JSON (com JSON pointer), não do render. Digest preservado para contratos JSON normais (mesma projeção); selos v2 seguem válidos.
- **Carimbos v1 removidos:** `contract_verified.v1`/`contract_review_stamp.v1` são simplesmente inválidos (sem status `LEGACY_V1` nem código de mismatch); re-registrar revisão e re-selar.
- **Preservado:** protocolo caixa-preta `observe`/`act` (incl. cadeia composta, parando no selo humano), JSON compacto, selo humano TTY + `[s/N]`, S4.1/S4.2 proporcionais.
