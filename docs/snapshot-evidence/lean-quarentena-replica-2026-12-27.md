# Lean quarentena — réplica limpa (2026-12-27 noite)
Pré-registro: lean-quarentena-preregistro-2026-12-27.md. Sem commit/push/compra, caixa US$0, allowance Go.
Separação diffs: mix-03 (guaranteeAccepted/prompt/adjudicação reject/teste) separado conceitualmente de lean (--system-probe-lean/pré-selo enxuto/systemProbe/config) e de --reviewer-model; nada commitado.
Réplica fresh_medium_calibrated_v6, custo total ledger incl probe/review/reparo (allowance por turno soma = usd_real):
- GLM: Aegis US$0,01801 vs Sem US$0,00968, razão 1,86x, mediana 1,81x, holdout 4/4x4/4, fg 0x0, close 3/4, pré-selo 11,2%. Pares 3,38/1,03/1,93/1,69x.
- DeepSeek: Aegis US$0,07436 vs Sem US$0,00892, razão 8,34x, mediana 9,19x, holdout 4/4x4/4, fg 0x0, close 2/4, pré-selo 4,1%. Pares 4,12/3,76/14,27/14,88x, cauda pós-selo 21-27 turnos.
- Agregado: US$0,09237 vs US$0,01860, razão 4,97x (antes 4,05x), holdout 8/8x8/8, fg 0x0, close 5/8.
Veredito critério: lean NÃO vence agregado (>2,5 empatando, sem garantia demonstrável pois Sem fg 0). Descarte como padrão defensável — decisão prévia certa no agregado. Diabo certo parcial: GLM isolado replicou 1,86x <=2,5 (antes 3,61x), variância enorme entre modelos/rodadas; quarentena por modelo (GLM) justificável, promoção geral não. DeepSeek lean é retrabalho.
Ledger traceability: task_hash/manifest_hash/turn_log allowance presentes e consistentes, mas runs/ e manifest/holdouts untracked — não reproduzível a partir do commit; diabo certo nesse ponto.
Ledgers: benchmarks/flow/runs/lean-repl-{glm,deepseek}-go-2026-12-27.jsonl
ELI5: mochila menor com GLM custou menos do dobro e empatou; com DeepSeek custou 8x empatando. Jogar fora para todos foi certo; guardar só para GLM em quarentena é o pedaço que o diabo acertou.
