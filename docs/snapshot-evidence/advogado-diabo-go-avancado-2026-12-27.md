# Advogado do diabo — commits e decisões Aegis (2026-12-27)

Modelo juiz via OpenCode Go (allowance da assinatura, não saldo Zen): `kimi-k3.1-pro-fast`, topo de preço do catálogo Go ao vivo entre modelos chat-completions utilizáveis pela ponte (US$4/M entrada, US$20/M saída; Gemini 4 Argon empata em preço mas usa API interactions, fora da ponte). Segunda chamada: billing_source go, caixa US$0, list_cost US$0,146984, allowance US$0,440952. Primeira chamada truncou em reasoning sem veredito; allowance dela não capturada.

## Veredito do juiz, com correções de leitura
- 46ae8e8: BEST como rascunho de contrato pequeno/revisável; não prova produto/host.
- cfcd563: WRONG como unidade de commit (37 arquivos acoplando harness/probe/políticas/avaliação; suite 374/375 + focal não é suite limpa; mix03 fix uncommitted confunde causalidade), embora instrumento útil. Deveria dividir e versionar ledgers.
- Instrumentar antes de host: DEFENSIBLE; risco de provar instrumento, não transferência. Alternativa: fatia vertical mínima no host + telemetria.
- Light check-only: BEST provisório. Correção: mediana 2,89 é razão de custo, não atratividade; holdout 7/8 vs 8/8 e false onde Sem passa sustentam não promover.
- Standard/high only: DEFENSIBLE, escopo conservador, n pequeno, escopo parcial code-only.
- Descartar system-probe-lean: WRONG como descarte definitivo; correto excluir da prova selada, errado abandonar linha com pré-selo 46,4%→6–8%. Resultado confundido por diff compartilhada com mix03, não refutado. Racional: quarentena, separar diffs, repetir limpo. Contraponto nosso: critério pré-registrado morreu (razão 4,05x, false 0=0, Sem 8/8), então não promover era obrigatório; preservar como hipótese é o ponto válido.
- Freio caro, não economia/entrega: DEFENSIBLE com reformulação: "freio condicional e caro no escopo medido; economia líquida e entrega ainda não demonstradas". Correção: E4 2,008x é custo, não economia de probe.
- Geral: DEFENSIBLE como consolidação cautelosa de pesquisa, não BEST; WRONG apresentar como garantia de produto/entrega ou refutação final de economia.

## Reversão
Lean limpo replicado mantendo false/holdout/close com economia líquida reverte descarte e tese econômica. Ganhos sumindo torna descarte defensável. Light só promove igualando robustez com menor custo. Falha em host rebaixa bancada a evidência de instrumento. Commit mix03 separado e ledgers rastreáveis antes de qualquer claim forte.
